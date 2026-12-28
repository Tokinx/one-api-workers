import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { Hono } from "hono";
import { api as adminApi } from "../src/admin";
import db from "../src/db";
import { createAdminSession } from "../src/admin/auth_shared";
import { buildTelegramVerificationFingerprint, saveSystemConfig } from "../src/system-config";
import { createTestDatabase } from "./helpers/sqlite-d1";

const app = new Hono<HonoCustomType>().route("/", adminApi);
const origin = "https://admin.example.com";
function device() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const id = randomBytes(32);
    const credential = { id: id.toString("base64url"), rawId: id.toString("base64url"), type: "public-key", clientExtensionResults: {} };
    return { privateKey, jwk: publicKey.export({ format: "jwk" }), id, credential };
}
const laptop = device();
const phone = device();
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest();
const rpHash = hash(new URL(origin).hostname);
let fixture: ReturnType<typeof createTestDatabase>;
let cookie: string;

beforeEach(async () => {
    fixture = createTestDatabase();
    fixture.context.env.ADMIN_TOKEN = "fixture-admin";
    await db.migrate(fixture.context);
    cookie = "oaw_admin_session=" + (await createAdminSession(fixture.context, false)).sessionToken;
});
afterEach(() => fixture.close());

function post(path: string, body = {}, session = "", requestOrigin = origin) {
    return app.request(origin + "/api/admin/auth/" + path, {
        method: "POST", headers: { origin: requestOrigin, cookie: session, "content-type": "application/json" },
        body: JSON.stringify(body),
    }, fixture.context.env);
}

async function register(name = "Laptop", { jwk, id, credential } = laptop, expected = 200) {
    const options = await (await post("passkey/register/options", { name }, cookie)).json();
    expect(options.authenticatorSelection.userVerification).toBe("required");
    const { challenge } = options;
    const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
        [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")],
    ]));
    const authData = Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4 + 16), Buffer.from([0, id.length]), id, cose]);
    const attestationObject = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([
        ["fmt", "none"], ["attStmt", new Map()], ["authData", authData],
    ]));
    const response = { ...credential, response: {
        clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin })).toString("base64url"),
        attestationObject: Buffer.from(attestationObject).toString("base64url"),
    } };
    const result = await post("passkey/register/verify", { challenge, response, name }, cookie);
    expect(result.status).toBe(expected);
}

async function assertion(flags = 5, signedOrigin = origin, { privateKey, credential } = laptop) {
    const { challenge, userVerification } = await (await post("passkey/login/options")).json();
    expect(userVerification).toBe("required");
    const data = Buffer.from(JSON.stringify({ type: "webauthn.get", origin: signedOrigin, challenge }));
    const auth = Buffer.concat([rpHash, Buffer.from([flags, 0, 0, 0, 0])]);
    return { challenge, response: { ...credential, response: {
        clientDataJSON: data.toString("base64url"), authenticatorData: auth.toString("base64url"),
        signature: sign("sha256", Buffer.concat([auth, hash(data)]), privateKey).toString("base64url"),
    } } };
}

test("only an authenticated administrator can manage the passkey", async () => {
    for (const path of ["list", "register/options", "register/verify", "toggle", "remove"]) {
        expect((await post("passkey/" + path)).status).toBe(401);
    }
    expect((await post("passkey/register/options", {}, cookie, "https://other.example.com")).status).toBe(403);
    await register();
    expect((await post("passkey/register/options", { name: " laptop " }, cookie)).status).toBe(409);
    const pending = await assertion();
    expect((await post("passkey/toggle", { enabled: false }, cookie)).status).toBe(200);
    expect((await post("passkey/login/options")).status).toBe(403);
    expect((await post("passkey/login/verify", pending)).status).toBe(401);
    await post("passkey/toggle", { enabled: true }, cookie);
    expect(await (await post("passkey/status")).json()).toEqual({ enabled: true, registered: true });
    await post("passkey/remove", { id: laptop.credential.id }, cookie);
    expect(await (await post("passkey/status")).json()).toEqual({ enabled: false, registered: false });
});

test("login requires device verification, valid origin, signature and fresh challenge", async () => {
    await register();
    const invalid = await assertion();
    invalid.response.response.signature = "AA";
    for (const body of [invalid, await assertion(1), await assertion(5, "https://other.example.com")]) {
        expect((await post("passkey/login/verify", body)).status).toBe(401);
    }
    const expired = await assertion();
    fixture.sqlite.exec("UPDATE admin_passkey_challenge SET expires_at = 0");
    expect((await post("passkey/login/verify", expired)).status).toBe(400);
});

test("a signed passkey grants one session without Telegram code, token login still requires it", async () => {
    await register();
    await saveSystemConfig(fixture.context, {
        displayDecimals: 6, apiDocs: { enabled: true },
        adminSecurity: {
            enabled: true, telegramBotToken: "bot", telegramChatId: "chat",
            verifiedFingerprint: buildTelegramVerificationFingerprint("bot", "chat"), verifiedAt: new Date().toISOString(),
        },
    });
    const telegram = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }));
    try {
        const body = await assertion();
        const results = await Promise.all([post("passkey/login/verify", body), post("passkey/login/verify", body)]);
        expect(results.map(r => r.status).sort()).toEqual([200, 400]);
        const success = results.find(r => r.ok)!;
        expect((await success.json()).data.requiresVerification).toBe(false);
        const session = success.headers.get("set-cookie")!.split(";")[0];
        expect((await post("passkey/toggle", { enabled: true }, session)).status).toBe(200);
        expect(fixture.sqlite.query("SELECT * FROM admin_login_challenge").all()).toHaveLength(0);
        const token = await post("login", { token: "fixture-admin" });
        expect((await token.json()).data.requiresVerification).toBe(true);
    } finally {
        telegram.mockRestore();
    }
});

test("device names stay private and deleting one key revokes only that credential", async () => {
    await register();
    const options = await (await post("passkey/register/options", { name: "Phone" }, cookie)).json();
    expect(options.excludeCredentials.map(key => key.id)).toEqual([laptop.credential.id]);
    await register(" Phone ", phone);
    await register("Other", phone, 409);
    const keys = [{ id: laptop.credential.id, name: "Laptop" }, { id: phone.credential.id, name: "Phone" }];
    expect(await (await post("passkey/list", {}, cookie)).json()).toEqual({ enabled: true, registered: true, keys });
    expect(await (await post("passkey/status")).json()).toEqual({ enabled: true, registered: true });
    const login = await (await post("passkey/login/options")).json();
    expect(login.allowCredentials).toEqual(keys.map(({ id }) => ({ type: "public-key", id })));
    expect((await post("passkey/login/verify", await assertion())).status).toBe(200);
    const pending = await assertion();
    expect((await post("passkey/remove", {}, cookie)).status).toBe(400);
    expect((await post("passkey/remove", { id: "unknown" }, cookie)).status).toBe(404);
    const result = await post("passkey/remove", { id: laptop.credential.id }, cookie);
    expect(await result.json()).toEqual({ enabled: true, registered: true, keys: [keys[1]] });
    expect((await post("passkey/login/verify", pending)).status).toBe(401);
    expect((await post("passkey/login/verify", await assertion(5, origin, phone))).status).toBe(200);
    expect((await post("passkey/rename", { id: phone.credential.id, name: "New" }, cookie)).status).toBe(404);
});

test("names are required and adding a second device respects a disabled switch", async () => {
    for (const name of [null, "   ", "a".repeat(65), "bad\nname"]) {
        expect((await post("passkey/register/options", { name }, cookie)).status).toBe(400);
    }
    await register();
    await post("passkey/toggle", { enabled: false }, cookie);
    await register("Phone", phone);
    expect((await post("passkey/login/options")).status).toBe(403);
    await post("passkey/toggle", { enabled: true }, cookie);
    expect((await (await post("passkey/login/options")).json()).allowCredentials).toHaveLength(2);
});
