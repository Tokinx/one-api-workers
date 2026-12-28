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
const readKey = (c: AdminContext) => c.env.DB.prepare(
    "SELECT * FROM admin_passkey WHERE origin = ?"
).bind(originOf(c)).first<Passkey>();

passkeys.post("/status", async c => {
    const key = await readKey(c);
    return c.json({ enabled: !!key?.enabled, registered: !!key });
});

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
    if (await readKey(c)) return c.text("PassKey already registered", 409);
    const options = await generateRegistrationOptions({
        rpID: new URL(originOf(c)).hostname,
        rpName: "One API on Workers",
        userName: "admin",
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    await saveChallenge(c, "register", options.challenge);
    return c.json(options);
});

passkeys.post("/register/verify", async c => {
    const body = await c.req.json<{ challenge: string; response: RegistrationResponseJSON }>().catch(() => null);
    if (!body || !await consumeChallenge(c, "register", body.challenge)) return c.text("Invalid challenge", 400);
    const result = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: body.challenge,
        expectedOrigin: originOf(c),
        expectedRPID: new URL(originOf(c)).hostname,
        requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) return c.text("PassKey registration failed", 400);
    const { id, publicKey, counter } = result.registrationInfo.credential;
    const insert = await c.env.DB.prepare(`INSERT INTO admin_passkey (origin, id, public_key, counter)
        VALUES (?, ?, ?, ?) ON CONFLICT(origin) DO NOTHING`)
        .bind(originOf(c), id, isoBase64URL.fromBuffer(publicKey), counter).run();
    if (!insert.meta.changes) return c.text("PassKey already registered", 409);
    return c.json({ enabled: true, registered: true });
});

passkeys.post("/toggle", async c => {
    const body = await c.req.json<{ enabled: boolean }>().catch(() => null);
    if (typeof body?.enabled !== "boolean") return c.text("Invalid setting", 400);
    const result = await c.env.DB.prepare("UPDATE admin_passkey SET enabled = ? WHERE origin = ?")
        .bind(Number(body.enabled), originOf(c)).run();
    if (!result.meta.changes) return c.text("No PassKey", 409);
    return c.json({ enabled: body.enabled, registered: true });
});

passkeys.post("/remove", async c => {
    await c.env.DB.prepare("DELETE FROM admin_passkey WHERE origin = ?").bind(originOf(c)).run();
    return c.json({ enabled: false, registered: false });
});

passkeys.post("/login/options", async c => {
    const key = await readKey(c);
    if (!key?.enabled) return c.text("PassKey unavailable", 403);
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
        allowCredentials: [{ id: key.id }],
    });
    await saveChallenge(c, "login", options.challenge);
    return c.json(options);
});

passkeys.post("/login/verify", async c => {
    const body = await c.req.json<{ challenge: string; response: AuthenticationResponseJSON }>().catch(() => null);
    if (!body || !await consumeChallenge(c, "login", body.challenge)) return c.text("Invalid challenge", 400);
    const key = await readKey(c);
    if (!key?.enabled || key.id !== body.response?.id) return c.text("Invalid PassKey", 401);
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
