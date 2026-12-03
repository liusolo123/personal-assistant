// Exercises account-level GitHub PAT storage, verification, and device-token management (ADR 0042).
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { adminPass, json, lxyPass, startSharedApp } from "./shared-app.ts";

type FakeRepository = { full_name: string; default_branch: string; private: boolean; updated_at: string };
type FakeMode = "ok" | "unauthorized" | "forbidden" | "rate_limited" | "server" | "invalid" | "drop";
type SavedRepository = { fullName: string; defaultBranch: string; private: boolean; updatedAt: number | null };
type SaveBody = {
	configured: boolean;
	updatedAt: number;
	tokenExpiresAt: number | null;
	repositories: SavedRepository[];
};
type TestBody = {
	ok: boolean;
	checkedAt: number;
	tokenExpiresAt: number | null;
	repositories: SavedRepository[];
	error: { code: string; message: string } | null;
};
type FailureBody = { ok: boolean; repositories: SavedRepository[]; error: { code: string; message: string } };

const expirationHeader = "2026-12-31 23:59:59 UTC";
const expirationAt = Date.parse("2026-12-31T23:59:59Z");

test("GitHub PAT is stored privately, verified upstream, and managed only through the account path", async (t) => {
	const fake = await startFakeGitHub(t);
	const primaryToken = "github_pat_primary_account_1234567890";
	const replacementToken = "github_pat_replacement_account_0987654321";
	fake.allow(primaryToken);
	fake.allow(replacementToken);
	fake.setRepositories([
		{ full_name: "octo/hello", default_branch: "main", private: false, updated_at: "2026-11-30T10:00:00Z" },
		{ full_name: "octo/secret", default_branch: "trunk", private: true, updated_at: "2026-11-29T09:30:00Z" },
	]);
	const app = await startSharedApp(t, { githubApiBaseUrl: fake.url });
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	const other = await app.loginDevice("lxy", lxyPass, "Pixel 9", "android");
	const credentialPath = join(app.root, "assistant", "pi", "github.json");

	// Unconfigured accounts expose status only.
	assert.deepEqual(await status(phone, "/api/client/v1/github"), { configured: false, updatedAt: null });

	// The token is required, must be a printable single token, and is never echoed back.
	assert.equal((await phone.request("/api/client/v1/github", json({}, "PUT"))).status, 400);
	assert.equal((await phone.request("/api/client/v1/github", json({ token: 42 }, "PUT"))).status, 400);
	assert.equal((await phone.request("/api/client/v1/github", json({ token: " short " }, "PUT"))).status, 400);

	const savedResponse = await phone.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"));
	assert.equal(savedResponse.status, 200);
	const savedText = await savedResponse.text();
	assert.doesNotMatch(savedText, new RegExp(primaryToken));
	const saved = JSON.parse(savedText) as SaveBody;
	assert.equal(saved.configured, true);
	assert.equal(typeof saved.updatedAt, "number");
	assert.equal(saved.tokenExpiresAt, expirationAt);
	assert.deepEqual(saved.repositories, [
		{
			fullName: "octo/hello",
			defaultBranch: "main",
			private: false,
			updatedAt: Date.parse("2026-11-30T10:00:00Z"),
		},
		{
			fullName: "octo/secret",
			defaultBranch: "trunk",
			private: true,
			updatedAt: Date.parse("2026-11-29T09:30:00Z"),
		},
	]);

	// The credential lands at 0600 under the account's private Pi directory and matches the reported metadata.
	assert.equal(statSync(credentialPath).mode & 0o777, 0o600);
	const stored = JSON.parse(readFileSync(credentialPath, "utf8")) as { token: string; updatedAt: number };
	assert.deepEqual(stored, { token: primaryToken, updatedAt: saved.updatedAt });
	assert(fake.requests.some(({ authorization }) => authorization === `Bearer ${primaryToken}`));
	assert(fake.requests.every(({ accept }) => accept === "application/vnd.github+json"));
	assert(fake.requests.every(({ version }) => version === "2022-11-28"));

	// Re-checking the saved token reports connectivity, expiry, and the accessible repositories.
	const testedResponse = await phone.request("/api/client/v1/github/test", { method: "POST" });
	assert.equal(testedResponse.status, 200);
	const testedText = await testedResponse.text();
	assert.doesNotMatch(testedText, new RegExp(primaryToken));
	const tested = JSON.parse(testedText) as TestBody;
	assert.equal(tested.ok, true);
	assert.equal(tested.error, null);
	assert.equal(typeof tested.checkedAt, "number");
	assert.equal(tested.tokenExpiresAt, expirationAt);
	assert.deepEqual(tested.repositories, saved.repositories);
	assert.deepEqual(await status(phone, "/api/client/v1/github"), {
		configured: true,
		updatedAt: saved.updatedAt,
	});

	// A rejected replacement keeps the existing token, and upstream failures stay sanitized.
	const rejectedResponse = await phone.request(
		"/api/client/v1/github",
		json({ token: "github_pat_unknown_account_1111111111" }, "PUT"),
	);
	assert.equal(rejectedResponse.status, 401);
	const rejectedText = await rejectedResponse.text();
	assert.doesNotMatch(rejectedText, /github_pat_unknown_account_1111111111/);
	assert.equal((JSON.parse(rejectedText) as { code: string }).code, "invalid_token");
	assert.equal((JSON.parse(readFileSync(credentialPath, "utf8")) as { token: string }).token, primaryToken);

	fake.setMode("rate_limited");
	const limited = await phone.request("/api/client/v1/github/test", { method: "POST" });
	assert.equal(limited.status, 502);
	const limitedBody = (await limited.json()) as FailureBody;
	assert.equal(limitedBody.ok, false);
	assert.equal(limitedBody.error.code, "rate_limited");
	assert.deepEqual(limitedBody.repositories, []);
	assert.equal((await status(phone, "/api/client/v1/github")).configured, true);

	// Replacing a token updates both the file and the reported metadata.
	fake.setMode("ok");
	fake.setRepositories([
		{ full_name: "octo/renamed", default_branch: "develop", private: true, updated_at: "2026-12-01T08:00:00Z" },
	]);
	const replacedResponse = await phone.request("/api/client/v1/github", json({ token: replacementToken }, "PUT"));
	assert.equal(replacedResponse.status, 200);
	const replaced = (await replacedResponse.json()) as SaveBody;
	assert.ok(replaced.updatedAt >= saved.updatedAt);
	assert.deepEqual(replaced.repositories, [
		{
			fullName: "octo/renamed",
			defaultBranch: "develop",
			private: true,
			updatedAt: Date.parse("2026-12-01T08:00:00Z"),
		},
	]);
	assert.equal((JSON.parse(readFileSync(credentialPath, "utf8")) as { token: string }).token, replacementToken);

	// Accounts stay isolated: clearing one leaves the other token in place.
	assert.deepEqual(await status(other, "/api/client/v1/github"), { configured: false, updatedAt: null });
	assert.equal((await other.request("/api/client/v1/github", { method: "DELETE" })).status, 200);
	assert.equal((await status(phone, "/api/client/v1/github")).configured, true);

	// The admin control plane has no route to another account's credential.
	const admin = await app.session("assistant", adminPass);
	assert.equal((await admin.request("/api/admin/github")).status, 404);

	// A damaged credential file degrades to the unconfigured state instead of blocking the account.
	writeFileSync(credentialPath, "{not valid json");
	assert.deepEqual(await status(phone, "/api/client/v1/github"), { configured: false, updatedAt: null });
	assert.equal((await phone.request("/api/client/v1/github/test", { method: "POST" })).status, 409);

	// Clearing is idempotent, removes the file, and disables connection tests.
	const clearedResponse = await phone.request("/api/client/v1/github", { method: "DELETE" });
	assert.equal(clearedResponse.status, 200);
	assert.deepEqual(await clearedResponse.json(), { configured: false, updatedAt: null });
	assert.equal(existsSync(credentialPath), false);
	const clearedAgain = await phone.request("/api/client/v1/github", { method: "DELETE" });
	assert.equal(clearedAgain.status, 200);
	assert.deepEqual(await clearedAgain.json(), { configured: false, updatedAt: null });
	const unconfiguredTest = await phone.request("/api/client/v1/github/test", { method: "POST" });
	assert.equal(unconfiguredTest.status, 409);
	assert.equal(((await unconfiguredTest.json()) as FailureBody).error.code, "not_configured");
});

test("GitHub upstream failures map to sanitized errors and never overwrite a working token", async (t) => {
	const fake = await startFakeGitHub(t);
	const token = "github_pat_error_mapping_1234567890";
	fake.allow(token);
	fake.setRepositories([
		{ full_name: "octo/working", default_branch: "main", private: false, updated_at: "2026-11-28T12:00:00Z" },
	]);
	const app = await startSharedApp(t, { githubApiBaseUrl: fake.url });
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	const credentialPath = join(app.root, "assistant", "pi", "github.json");
	assert.equal((await phone.request("/api/client/v1/github", json({ token }, "PUT"))).status, 200);

	const cases: [FakeMode, number, string][] = [
		["unauthorized", 401, "invalid_token"],
		["forbidden", 502, "forbidden"],
		["rate_limited", 502, "rate_limited"],
		["server", 502, "server"],
		["invalid", 502, "invalid_response"],
		["drop", 502, "network"],
	];
	for (const [mode, expectedStatus, code] of cases) {
		fake.setMode(mode);
		const response = await phone.request("/api/client/v1/github/test", { method: "POST" });
		assert.equal(response.status, expectedStatus, mode);
		const text = await response.text();
		assert.doesNotMatch(text, new RegExp(token), mode);
		const body = JSON.parse(text) as FailureBody;
		assert.equal(body.ok, false, mode);
		assert.equal(body.error.code, code, mode);
		assert.deepEqual(body.repositories, [], mode);
		assert.equal((await status(phone, "/api/client/v1/github")).configured, true, mode);
	}

	// A failed save is validated upstream before the old credential is touched.
	const rejectedToken = "github_pat_failed_save_2222222222";
	fake.allow(rejectedToken);
	fake.setMode("server");
	const failedSave = await phone.request("/api/client/v1/github", json({ token: rejectedToken }, "PUT"));
	assert.equal(failedSave.status, 502);
	const failedText = await failedSave.text();
	assert.doesNotMatch(failedText, new RegExp(rejectedToken));
	assert.equal((JSON.parse(readFileSync(credentialPath, "utf8")) as { token: string }).token, token);

	// Missing expiry headers simply report no expiry.
	fake.setMode("ok");
	fake.setExpiration(null);
	const refreshed = await phone.request("/api/client/v1/github/test", { method: "POST" });
	assert.equal(refreshed.status, 200);
	assert.equal(((await refreshed.json()) as TestBody).tokenExpiresAt, null);
});

async function status(target: { request: (path: string, init?: RequestInit) => Promise<Response> }, path: string) {
	const response = await target.request(path);
	assert.equal(response.status, 200);
	return (await response.json()) as { configured: boolean; updatedAt: number | null };
}

type FakeRequest = { authorization: string | undefined; accept: string | undefined; version: string | undefined };

async function startFakeGitHub(t: TestContext) {
	const allowed = new Set<string>();
	const requests: FakeRequest[] = [];
	let repositories: FakeRepository[] = [];
	let mode: FakeMode = "ok";
	let expiration: string | null = expirationHeader;

	const server = createServer((request, response) => {
		requests.push({
			authorization: header(request.headers.authorization),
			accept: header(request.headers.accept),
			version: header(request.headers["x-github-api-version"]),
		});
		if (mode === "drop") {
			request.socket.destroy();
			return;
		}
		const url = new URL(request.url ?? "", "http://localhost");
		if (request.method !== "GET" || url.pathname !== "/user/repos") {
			respond(response, 404, { message: "Not Found" });
			return;
		}
		const token = /^Bearer (.+)$/.exec(header(request.headers.authorization) ?? "")?.[1];
		if (mode === "unauthorized" || !token || !allowed.has(token)) {
			respond(response, 401, { message: "Bad credentials" });
			return;
		}
		if (mode === "forbidden") {
			respond(response, 403, { message: "Forbidden" });
			return;
		}
		if (mode === "rate_limited") {
			respond(response, 429, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" });
			return;
		}
		if (mode === "server") {
			respond(response, 503, { message: "Service Unavailable" });
			return;
		}
		if (mode === "invalid") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end("not json");
			return;
		}
		respond(response, 200, repositories, {}, expiration);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	);
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		allow(token: string) {
			allowed.add(token);
		},
		setRepositories(value: FakeRepository[]) {
			repositories = value;
		},
		setMode(value: FakeMode) {
			mode = value;
		},
		setExpiration(value: string | null) {
			expiration = value;
		},
	};
}

function respond(
	response: ServerResponse,
	status: number,
	body: object,
	headers: Record<string, string> = {},
	expiration: string | null = null,
): void {
	response.writeHead(status, {
		"content-type": "application/json",
		...(expiration ? { "github-authentication-token-expiration": expiration } : {}),
		...headers,
	});
	response.end(JSON.stringify(body));
}

function header(value: string | string[] | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}
