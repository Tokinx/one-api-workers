import { Hono, type Context } from "hono";
import {
    generateAuthenticationOptions, generateRegistrationOptions,
    verifyAuthenticationResponse, verifyRegistrationResponse,
    type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { getSystemConfig, isTelegramSecurityEnabled } from "../system-config";
import { buildDirectLoginResponse } from "./auth_api";
import {
    consumeAdminRateLimit, getAdminSessionTokenFromRequest, getRequestMetadata,
    sendAdminLoginResultNotification, toSha256Hex,
} from "./auth_shared";

type AdminContext = Context<HonoCustomType>;
type Passkey = { id: string; public_key: string; counter: number; enabled: number };
type Purpose = "register" | "login";

export const passkeys = new Hono<HonoCustomType>();

passkeys.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const origin = c.req.header("Origin");
    const allowed = (c.env.ADMIN_CORS_ORIGINS || "").split(",").map(value => value.trim());
    if (!origin || origin === "null" || (origin !== new URL(c.req.url).origin && !allowed.includes(origin))) {
        return c.text("Invalid origin", 403);
    }
    const url = new URL(origin);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) {
        return c.text("PassKey requires HTTPS or localhost", 403);
    }
    await next();
});

const originOf = (c: AdminContext) => c.req.header("Origin")!;
const readKeys = async (c: AdminContext) => (await c.env.DB.prepare(
    "SELECT id, name, enabled FROM admin_passkey WHERE origin = ? ORDER BY rowid"
).bind(originOf(c)).all<{ id: string; name: string; enabled: number }>()).results;

const settings = async (c: AdminContext) => {
    const keys = await readKeys(c);
    return c.json({
        registered: keys.length > 0,
        enabled: !!keys[0]?.enabled,
        keys: keys.map(({ id, name }) => ({ id, name })),
    });
};

function parseName(value: unknown) {
    if (typeof value !== "string") return null;
    const name = value.trim();
    return name.length > 0 && name.length <= 64 && !/[\x00-\x1f\x7f]/.test(name) ? name : null;
}

passkeys.post("/status", async c => {
    const key = await c.env.DB.prepare("SELECT enabled FROM admin_passkey WHERE origin = ? LIMIT 1")
        .bind(originOf(c)).first<{ enabled: number }>();
    return c.json({ enabled: !!key?.enabled, registered: !!key });
});

passkeys.post("/list", settings);

async function sessionHash(c: AdminContext, purpose: Purpose) {
    return purpose === "register" ? toSha256Hex(getAdminSessionTokenFromRequest(c) || "") : "";
}

async function saveChallenge(c: AdminContext, purpose: Purpose, challenge: string) {
    const now = Date.now();
    await c.env.DB.batch([
        c.env.DB.prepare("DELETE FROM admin_passkey_challenge WHERE expires_at <= ?").bind(now),
        c.env.DB.prepare(`INSERT INTO admin_passkey_challenge
            (challenge, origin, purpose, session_hash, expires_at) VALUES (?, ?, ?, ?, ?)`)
            .bind(challenge, originOf(c), purpose, await sessionHash(c, purpose), now + 120_000),
    ]);
}

async function consumeChallenge(c: AdminContext, purpose: Purpose, challenge: string) {
    if (typeof challenge !== "string") return false;
    const result = await c.env.DB.prepare(`DELETE FROM admin_passkey_challenge
        WHERE challenge = ? AND origin = ? AND purpose = ? AND session_hash = ? AND expires_at > ?`)
        .bind(challenge, originOf(c), purpose, await sessionHash(c, purpose), Date.now()).run();
    return result.meta.changes === 1;
}

passkeys.post("/register/options", async c => {
    const body = await c.req.json<{ name: string }>().catch(() => null);
    const name = parseName(body?.name);
    if (!name) return c.text("Invalid PassKey name", 400);
    const keys = await readKeys(c);
    if (keys.some(key => key.name.toLowerCase() === name.toLowerCase())) {
        return c.text("PassKey name already used", 409);
    }
    const options = await generateRegistrationOptions({
        rpID: new URL(originOf(c)).hostname,
        rpName: "One API on Workers",
        userName: "admin",
        excludeCredentials: keys.map(({ id }) => ({ id })),
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    await saveChallenge(c, "register", options.challenge);
    return c.json(options);
});

passkeys.post("/register/verify", async c => {
    const body = await c.req.json<{ name: string; challenge: string; response: RegistrationResponseJSON }>().catch(() => null);
    if (!body || !await consumeChallenge(c, "register", body.challenge)) return c.text("Invalid challenge", 400);
    const name = parseName(body.name);
    if (!name) return c.text("Invalid PassKey name", 400);
    const result = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: body.challenge,
        expectedOrigin: originOf(c),
        expectedRPID: new URL(originOf(c)).hostname,
        requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) return c.text("PassKey registration failed", 400);
    const { id, publicKey, counter } = result.registrationInfo.credential;
    // Enable the first key automatically. Later additions respect the global switch.
    const insert = await c.env.DB.prepare(`INSERT INTO admin_passkey (origin, id, public_key, counter, name, enabled)
        VALUES (?1, ?2, ?3, ?4, ?5, COALESCE((SELECT enabled FROM admin_passkey WHERE origin = ?1 LIMIT 1), 1))
        ON CONFLICT DO NOTHING`)
        .bind(originOf(c), id, isoBase64URL.fromBuffer(publicKey), counter, name).run();
    if (!insert.meta.changes) return c.text("PassKey or name already registered", 409);
    return settings(c);
});

passkeys.post("/toggle", async c => {
    const body = await c.req.json<{ enabled: boolean }>().catch(() => null);
    if (typeof body?.enabled !== "boolean") return c.text("Invalid setting", 400);
    const result = await c.env.DB.prepare("UPDATE admin_passkey SET enabled = ? WHERE origin = ?")
        .bind(Number(body.enabled), originOf(c)).run();
    if (!result.meta.changes) return c.text("No PassKey", 409);
    return settings(c);
});

passkeys.post("/remove", async c => {
    const body = await c.req.json<{ id: string }>().catch(() => null);
    if (typeof body?.id !== "string" || !body.id) return c.text("Missing PassKey ID", 400);
    const result = await c.env.DB.prepare("DELETE FROM admin_passkey WHERE origin = ? AND id = ?")
        .bind(originOf(c), body.id).run();
    if (!result.meta.changes) return c.text("PassKey not found", 404);
    return settings(c);
});

passkeys.post("/login/options", async c => {
    const keys = (await readKeys(c)).filter(key => key.enabled);
    if (!keys.length) return c.text("PassKey unavailable", 403);
    const limit = await consumeAdminRateLimit(c, {
        category: "passkey-login", maxAttempts: 12, windowMs: 60_000,
        blockDurationMs: 60_000, message: "Too many PassKey requests",
    }, getRequestMetadata(c).clientIp || "unknown");
    if (!limit.ok) {
        c.header("Retry-After", String(limit.retryAfterSeconds));
        return c.text(limit.message, 429);
    }
    const options = await generateAuthenticationOptions({
        rpID: new URL(originOf(c)).hostname,
        userVerification: "required",
        allowCredentials: keys.map(({ id }) => ({ id })),
    });
    await saveChallenge(c, "login", options.challenge);
    return c.json(options);
});

passkeys.post("/login/verify", async c => {
    const body = await c.req.json<{ challenge: string; response: AuthenticationResponseJSON }>().catch(() => null);
    if (!body || !await consumeChallenge(c, "login", body.challenge)) return c.text("Invalid challenge", 400);
    if (typeof body.response?.id !== "string") return c.text("Invalid PassKey", 401);
    const key = await c.env.DB.prepare("SELECT * FROM admin_passkey WHERE origin = ? AND id = ? AND enabled = 1")
        .bind(originOf(c), body.response.id).first<Passkey>();
    if (!key) return c.text("Invalid PassKey", 401);
    const result = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: body.challenge,
        expectedOrigin: originOf(c),
        expectedRPID: new URL(originOf(c)).hostname,
        credential: { id: key.id, publicKey: isoBase64URL.toBuffer(key.public_key), counter: key.counter },
        requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) return c.text("Invalid PassKey", 401);

    const update = await c.env.DB.prepare(`UPDATE admin_passkey SET counter = ?
        WHERE origin = ? AND id = ? AND public_key = ? AND enabled = 1 AND counter = ?`)
        .bind(result.authenticationInfo.newCounter, originOf(c), key.id, key.public_key, key.counter).run();
    if (!update.meta.changes) return c.text("PassKey changed", 409);

    const { adminSecurity } = await getSystemConfig(c);
    const telegram = isTelegramSecurityEnabled(adminSecurity);
    const response = await buildDirectLoginResponse(c, telegram);
    if (telegram) {
        await sendAdminLoginResultNotification(adminSecurity, c, "success")
            .catch(error => console.error("PassKey login notification failed", error));
    }
    return c.json(response);
});
