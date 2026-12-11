/**
 * Starting a live session on a live v2 deployment (plan section 4.3, step 1;
 * step 9a part 1, third review): the gateway checks the caller and the app,
 * takes the session's slots and answers a ticket with the relay's address,
 * and the relay takes the session only with that ticket. Everything is made
 * through the management API and removed afterwards.
 *
 *   V2_BASE_URL=https://gateway.example.com \
 *   V2_MANAGEMENT_KEY=agw_mgmt_… \
 *   V2_MOCK_URL=https://agw-test-v2-mock.<subdomain>.workers.dev/ \
 *   V2_RELAY_URL=https://agw-test-v2-relay.<subdomain>.workers.dev \
 *   pnpm --filter @app-ai-gateway/gateway-v2 smoke
 *
 * The connection points at the mock in `smoke/mock/`, so nothing is billed.
 * Skipped when any of these is not set.
 */
import { after, before, test } from "node:test";
import { admin, check, checkId, exchangeFrames, expectCode, expectResponse, readJson, same, send, uniqueSlug, websocketHandshake } from "./support.ts";

const base = process.env.V2_BASE_URL ?? "";
const mockUrl = process.env.V2_MOCK_URL ?? "";
const relay = process.env.V2_RELAY_URL ?? "";
const skip =
  base === "" || mockUrl === "" || relay === "" || (process.env.V2_MANAGEMENT_KEY ?? "") === ""
    ? "V2_BASE_URL, V2_MANAGEMENT_KEY, V2_MOCK_URL and V2_RELAY_URL are needed"
    : false;

const slug = uniqueSlug("smoke-session");
const created = { provider: "", app: "", key: "" };
/** An xAI connection on the same mock, and an app for its voice API (step 9b). */
const xaiSlug = uniqueSlug("smoke-xai-session");
const xai = { provider: "", app: "", key: "" };
const geminiSlug = uniqueSlug("smoke-gemini-session");
const gemini = { provider: "", app: "" };
/** An app for GPT-Live on the session connection (step 9g). */
const live = { app: "" };
/** An app for OpenAI's observed calls on the session connection (step 12). */
const observed = { app: "", key: "" };

before(async () => {
  if (skip !== false) return;
  const provider = await admin("POST", "/v2/admin/providers", { type: "openai", name: `Smoke ${slug}`, slug, secret: "sk-mock-smoke-key", baseUrl: mockUrl });
  same(provider.status, 201, "the session connection could not be made");
  created.provider = checkId(provider.body?.provider?.id, "the session connection's id");
  const app = await admin("POST", "/v2/admin/apps", {
    name: `Smoke ${slug}`,
    config: {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: { providers: { [slug]: { provider_endpoints: ["WS /v1/realtime"] } } },
    },
  });
  same(app.status, 201, "the session app could not be made");
  created.app = checkId(app.body?.app?.id, "the session app's id");
  const key = app.body?.api_key?.key;
  check(typeof key === "string" && key !== "", "the session app came with no key");
  created.key = key;
});

after(async () => {
  if (created.app !== "") await admin("DELETE", `/v2/admin/apps/${created.app}?confirm=${created.app}`);
  if (created.provider !== "") await admin("DELETE", `/v2/admin/providers/${created.provider}`);
  if (xai.app !== "") await admin("DELETE", `/v2/admin/apps/${xai.app}?confirm=${xai.app}`);
  if (xai.provider !== "") await admin("DELETE", `/v2/admin/providers/${xai.provider}`);
  if (gemini.app !== "") await admin("DELETE", `/v2/admin/apps/${gemini.app}?confirm=${gemini.app}`);
  if (gemini.provider !== "") await admin("DELETE", `/v2/admin/providers/${gemini.provider}`);
  if (live.app !== "") await admin("DELETE", `/v2/admin/apps/${live.app}?confirm=${live.app}`);
  if (observed.app !== "") await admin("DELETE", `/v2/admin/apps/${observed.app}?confirm=${observed.app}`);
});

async function startSession(body: Record<string, unknown>): Promise<Response> {
  return send(`/v2/apps/${created.app}/sessions/${slug}`, base, {
    method: "POST",
    headers: { authorization: `Bearer ${created.key}`, "content-type": "application/json", "x-end-user-id": "smoke-session-user" },
    body: JSON.stringify(body),
  });
}

test("a session starts with a ticket the gateway issues, and the relay takes that ticket", { skip }, async () => {
  const response = await startSession({ path: "v1/realtime", model: "gpt-realtime" });
  await expectResponse(response, 201, "starting a session");
  const body = await readJson(response);
  checkId(body?.session_id, "the session's id");
  check(typeof body?.ticket === "string" && body.ticket.length > 0, "the session came with no ticket");
  const relayUrl = new URL(String(body?.relay_url));
  same(relayUrl.pathname, "/v2/relay/session", "the session's relay address has another path");
  same(relayUrl.host, new URL(relay).host, "the session's relay address is not this deployment's relay");
  const opened = await websocketHandshake("/v2/relay/session", relay, { authorization: `Bearer ${body.ticket}` });
  check(opened === "opened", "the relay refused the ticket the gateway issued");
});

test("a started session forwards frames both ways, and our SDK gets the relay's own messages (step 9a part 1, fourth review)", { skip }, async () => {
  const response = await startSession({ path: "v1/realtime", model: "gpt-realtime" });
  await expectResponse(response, 201, "starting a session to forward frames");
  const body = await readJson(response);
  const frame = JSON.stringify({ type: "input_audio_buffer.append", audio: "AAAA" });
  // Sent at once: the relay holds it while the session starts, then forwards it. The mock echoes it.
  const got = await exchangeFrames("/v2/relay/session", relay, [frame], 3, { authorization: `Bearer ${String(body?.ticket)}`, "x-agw-relay-messages": "1" });
  const texts = got.map((item) => (typeof item === "string" ? item : ""));
  same((JSON.parse(texts[0] ?? "{}") as { type?: string }).type, "agw.session.started", "the first frame our SDK gets");
  same((JSON.parse(texts[1] ?? "{}") as { type?: string }).type, "session.created", "the provider's first event");
  same(texts[2], frame, "the frame the provider echoed");
});

test("a session's usage is booked once as a slice when it ends, even when the provider repeats an event (step 9a part 2)", { skip, timeout: 90_000 }, async () => {
  const response = await startSession({ path: "v1/realtime", model: "gpt-realtime" });
  await expectResponse(response, 201, "starting a session to count its usage");
  const body = await readJson(response);
  const sessionId = checkId(body?.session_id, "the session's id");
  // The mock answers one usage event, sent twice: the relay counts it once.
  const turn = JSON.stringify({ type: "mock.turn", event_id: "smoke-turn-1", usage: { input_tokens: 120, output_tokens: 30 }, repeat: 2 });
  const got = await exchangeFrames("/v2/relay/session", relay, [turn], 3, { authorization: `Bearer ${String(body?.ticket)}` });
  same(got.filter((item) => typeof item === "string" && item.startsWith('{"type":"mock.usage"')).length, 2, "the usage events the client got");
  // The client closed: the relay books the final slice, then closes the session.
  type Charge = { kind: string; input_tokens: number | null; output_tokens: number | null; cost_nano: number | null; price_source: string };
  let charges: Charge[] = [];
  for (let tries = 0; tries < 30; tries += 1) {
    const listed = await admin("GET", `/v2/admin/apps/${created.app}/charges?owner=${encodeURIComponent(sessionId)}`);
    same(listed.status, 200, "listing the session's charges");
    charges = (listed.body?.charges ?? []) as Charge[];
    if (charges.some((charge) => (charge.input_tokens ?? 0) > 0)) break;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  check(charges.length > 0 && charges.every((charge) => charge.kind === "slice"), "the session's usage was not booked as slices");
  same(charges.reduce((sum, charge) => sum + (charge.input_tokens ?? 0), 0), 120, "the session's input tokens");
  same(charges.reduce((sum, charge) => sum + (charge.output_tokens ?? 0), 0), 30, "the session's output tokens");
  // Tokens are never booked as free: priced, or left for the pricing sweep.
  for (const charge of charges.filter((c) => (c.input_tokens ?? 0) > 0)) {
    check(charge.cost_nano === null ? charge.price_source === "unresolved" : charge.cost_nano > 0, "a slice with tokens was booked as free");
  }
});

test("a client that hangs up during an answer still has that answer's usage booked (step 9a part 3)", { skip, timeout: 90_000 }, async () => {
  const response = await startSession({ path: "v1/realtime", model: "gpt-realtime" });
  await expectResponse(response, 201, "starting a session to close during an answer");
  const body = await readJson(response);
  const sessionId = checkId(body?.session_id, "the session's id");
  // The mock opens an answer, streams it for a second and reports its usage last.
  // The client hangs up as soon as the answer opens: the relay waits for it to finish.
  const answer = JSON.stringify({ type: "mock.answer", event_id: "smoke-answer-1", usage: { input_tokens: 70, output_tokens: 40 }, seconds: 1 });
  const got = await exchangeFrames("/v2/relay/session", relay, [answer], 2, { authorization: `Bearer ${String(body?.ticket)}` });
  same((JSON.parse(typeof got[1] === "string" ? got[1] : "{}") as { type?: string }).type, "response.created", "the frame the client hung up after");
  type Charge = { input_tokens: number | null; output_tokens: number | null };
  let charges: Charge[] = [];
  for (let tries = 0; tries < 30; tries += 1) {
    const listed = await admin("GET", `/v2/admin/apps/${created.app}/charges?owner=${encodeURIComponent(sessionId)}`);
    same(listed.status, 200, "listing the session's charges");
    charges = (listed.body?.charges ?? []) as Charge[];
    if (charges.some((charge) => (charge.input_tokens ?? 0) > 0)) break;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  same(charges.reduce((sum, charge) => sum + (charge.input_tokens ?? 0), 0), 70, "the answer's input tokens");
  same(charges.reduce((sum, charge) => sum + (charge.output_tokens ?? 0), 0), 40, "the answer's output tokens");
});

test("an OpenAI Realtime session books its input transcription apart, at the transcription model's price (step 9e)", { skip, timeout: 90_000 }, async () => {
  const response = await startSession({ path: "v1/realtime", model: "gpt-realtime" });
  await expectResponse(response, 201, "starting a session that transcribes");
  const body = await readJson(response);
  const sessionId = checkId(body?.session_id, "the session's id");
  // The mock says the session transcribes with gpt-4o-transcribe, then sends one transcription's usage.
  const transcribe = JSON.stringify({
    type: "mock.transcribe",
    event_id: "smoke-transcription-1",
    model: "gpt-4o-transcribe",
    usage: { type: "tokens", input_tokens: 60, input_token_details: { text_tokens: 5, audio_tokens: 55 }, output_tokens: 10, total_tokens: 70 },
  });
  await exchangeFrames("/v2/relay/session", relay, [transcribe], 4, { authorization: `Bearer ${String(body?.ticket)}` });
  type Charge = { id: string; model: string | null; input_tokens: number | null; output_tokens: number | null; cost_nano: number | null; price_source: string; session_ms: number | null };
  let transcription: Charge | undefined;
  for (let tries = 0; tries < 30 && transcription === undefined; tries += 1) {
    const listed = await admin("GET", `/v2/admin/apps/${created.app}/charges?owner=${encodeURIComponent(sessionId)}`);
    same(listed.status, 200, "listing the session's charges");
    transcription = ((listed.body?.charges ?? []) as Charge[]).find((charge) => charge.id.endsWith(":transcription:gpt-4o-transcribe"));
    if (transcription === undefined) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  check(transcription !== undefined, "the session's input transcription was not booked apart");
  same(transcription.model, "gpt-4o-transcribe", "the transcription's model");
  same(transcription.input_tokens, 60, "the transcription's input tokens");
  same(transcription.output_tokens, 10, "the transcription's output tokens");
  // At gpt-4o-transcribe's list price: 60 x $2.50 + 10 x $10.00 a million tokens. Never free.
  same(transcription.cost_nano, 250_000, "the transcription's cost");
  same(transcription.session_ms ?? 0, 0, "the transcription's connection time");
});

test("our SDK comes back to the same session after its link drops, with the reconnect secret as its first message (step 9a part 3)", { skip }, async () => {
  const response = await startSession({ path: "v1/realtime", model: "gpt-realtime" });
  await expectResponse(response, 201, "starting a session to reconnect to");
  const body = await readJson(response);
  const headers = { authorization: `Bearer ${String(body?.ticket)}`, "x-agw-relay-messages": "1" };
  // The first link gets the start, then drops: any close but 1000 or 1001.
  const first = await exchangeFrames("/v2/relay/session", relay, [], 2, headers, 4001);
  const started = JSON.parse(typeof first[0] === "string" ? first[0] : "{}") as { type?: string; reconnect_secret?: string; deadline?: number };
  same(started.type, "agw.session.started", "the first frame our SDK gets");
  const frame = JSON.stringify({ type: "input_audio_buffer.append", audio: "BBBB" });
  const again = await exchangeFrames("/v2/relay/session", relay, [JSON.stringify({ type: "agw.reconnect", secret: started.reconnect_secret }), frame], 2, headers);
  const resumed = JSON.parse(typeof again[0] === "string" ? again[0] : "{}") as { type?: string; deadline?: number };
  same(resumed.type, "agw.session.resumed", "the first frame after coming back");
  same(resumed.deadline, started.deadline, "the deadline after coming back");
  same(again[1], frame, "the frame the provider echoed after coming back");
});

test("a session the app doesn't allow, or a path that isn't a live session, is refused", { skip }, async () => {
  const notSession = await startSession({ path: "v1/chat/completions", model: "gpt-4o-mini" });
  same(notSession.status, 403, "a path that isn't a live session");
  expectCode(await readJson(notSession), "path_not_allowed", "a path that isn't a live session");
  const noModel = await startSession({ path: "v1/realtime" });
  same(noModel.status, 400, "a session with no model");
});

test("an xAI voice session is billed by its clock from the first audio, plus each text message, at the list price (step 9b)", { skip, timeout: 90_000 }, async () => {
  // xAI's adapter against the mock: it reads the client's frames, so the mock's echo is enough.
  const provider = await admin("POST", "/v2/admin/providers", { type: "xai", name: `Smoke ${xaiSlug}`, slug: xaiSlug, secret: "xai-mock-smoke-key", baseUrl: mockUrl });
  same(provider.status, 201, "the xAI connection could not be made");
  xai.provider = checkId(provider.body?.provider?.id, "the xAI connection's id");
  const app = await admin("POST", "/v2/admin/apps", {
    name: `Smoke ${xaiSlug}`,
    config: {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: { providers: { [xaiSlug]: { provider_endpoints: ["WS /v1/realtime"] } } },
    },
  });
  same(app.status, 201, "the xAI app could not be made");
  xai.app = checkId(app.body?.app?.id, "the xAI app's id");
  xai.key = String(app.body?.api_key?.key ?? "");
  const response = await send(`/v2/apps/${xai.app}/sessions/${xaiSlug}`, base, {
    method: "POST",
    headers: { authorization: `Bearer ${xai.key}`, "content-type": "application/json", "x-end-user-id": "smoke-xai-user" },
    body: JSON.stringify({ path: "v1/realtime", model: "grok-voice-3.0" }),
  });
  await expectResponse(response, 201, "starting an xAI session");
  const body = await readJson(response);
  const sessionId = checkId(body?.session_id, "the xAI session's id");
  const frames = [
    JSON.stringify({ type: "session.update", session: { voice: "eve" } }),
    JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] } }),
    JSON.stringify({ type: "input_audio_buffer.append", audio: "AAAA" }),
  ];
  // The mock's first event, then its echo of each frame. The link stays open a second after, so the
  // session has time on its clock: a deployed object's clock moves only between its events.
  await exchangeFrames("/v2/relay/session", relay, frames, 4, { authorization: `Bearer ${String(body?.ticket)}` }, 1000, 1_000);
  type Charge = { cost_nano: number | null; price_source: string; unit: string | null; session_ms: number | null };
  let charges: Charge[] = [];
  for (let tries = 0; tries < 30; tries += 1) {
    const listed = await admin("GET", `/v2/admin/apps/${xai.app}/charges?owner=${encodeURIComponent(sessionId)}`);
    same(listed.status, 200, "listing the xAI session's charges");
    charges = (listed.body?.charges ?? []) as Charge[];
    // The first checkpoint may book the text message alone; the close books the time after it.
    if (charges.some((charge) => (charge.session_ms ?? 0) > 0)) break;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  check(charges.length > 0, "the xAI session's usage was not booked");
  // Each slice at the list price: by its time, or by its text messages alone when it has no time.
  check(charges.every((charge) => charge.price_source === "list_rate" && (charge.unit === "session_seconds" || charge.unit === "text_messages")), "the xAI session was not billed by its clock and text messages at the list price");
  const cost = charges.reduce((sum, charge) => sum + (charge.cost_nano ?? 0), 0);
  // One text message is $0.004 (4,000,000 nano-dollars); the time from the first audio adds to it.
  check(cost > 4_000_000, "the xAI session cost less than one text message and its time");
  check(charges.reduce((sum, charge) => sum + (charge.session_ms ?? 0), 0) > 0, "the xAI session booked no time from its first audio");
});

test("a Gemini Live session is billed by its turns' tokens, audio at its own rate, at the list price, through a goAway (step 9d)", { skip, timeout: 90_000 }, async () => {
  const provider = await admin("POST", "/v2/admin/providers", { type: "gemini", name: `Smoke ${geminiSlug}`, slug: geminiSlug, secret: "gemini-mock-smoke-key", baseUrl: mockUrl });
  same(provider.status, 201, "the Gemini connection could not be made");
  gemini.provider = checkId(provider.body?.provider?.id, "the Gemini connection's id");
  const app = await admin("POST", "/v2/admin/apps", {
    name: `Smoke ${geminiSlug}`,
    config: {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: { providers: { [geminiSlug]: { provider_endpoints: ["WS /ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"] } } },
    },
  });
  same(app.status, 201, "the Gemini app could not be made");
  gemini.app = checkId(app.body?.app?.id, "the Gemini app's id");
  const key = String(app.body?.api_key?.key ?? "");
  const response = await send(`/v2/apps/${gemini.app}/sessions/${geminiSlug}`, base, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-end-user-id": "smoke-gemini-user" },
    body: JSON.stringify({ path: "ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent", model: "gemini-3.8-live" }),
  });
  await expectResponse(response, 201, "starting a Gemini Live session");
  const body = await readJson(response);
  const sessionId = checkId(body?.session_id, "the Gemini session's id");
  const turn = (text: string) => JSON.stringify({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } });
  // The mock warns with goAway on the second turn: the relay hides it and swaps once that answer is done.
  const frames = await exchangeFrames(
    "/v2/relay/session",
    relay,
    [JSON.stringify({ setup: { model: "models/gemini-cheap" } }), turn("hello"), turn("goaway")],
    5,
    { authorization: `Bearer ${String(body?.ticket)}` },
    1000,
    1_000,
  );
  const keys = frames.map((frame) => Object.keys(JSON.parse(typeof frame === "string" ? frame : new TextDecoder().decode(frame)) as object).join(","));
  same(keys.join(" "), "setupComplete serverContent serverContent,usageMetadata serverContent serverContent,usageMetadata", "what the client got: one setup and two answers, never goAway or a handle");
  type Charge = { cost_nano: number | null; price_source: string; input_tokens: number; output_tokens: number };
  let charges: Charge[] = [];
  for (let tries = 0; tries < 30; tries += 1) {
    const listed = await admin("GET", `/v2/admin/apps/${gemini.app}/charges?owner=${encodeURIComponent(sessionId)}`);
    same(listed.status, 200, "listing the Gemini session's charges");
    charges = (listed.body?.charges ?? []) as Charge[];
    if (charges.reduce((sum, charge) => sum + charge.input_tokens, 0) >= 200) break;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  same(charges.reduce((sum, charge) => sum + charge.input_tokens, 0), 200, "the Gemini session's input tokens");
  same(charges.reduce((sum, charge) => sum + charge.output_tokens, 0), 40, "the Gemini session's output tokens");
  check(charges.every((charge) => charge.price_source === "list_rate"), "the Gemini session was not billed at the list price");
  // Two turns at $0.75 a million for 60 text tokens in, $3 for 40 audio in, $12 for 20 audio out.
  const cost = charges.reduce((sum, charge) => sum + (charge.cost_nano ?? 0), 0);
  same(cost, 2 * (60 * 750 + 40 * 3_000 + 20 * 12_000), "the Gemini session's cost by modality");
});

test("a GPT-Live session locks its model, and books each backend call apart at the backend model's price (step 9g)", { skip, timeout: 90_000 }, async () => {
  const app = await admin("POST", "/v2/admin/apps", {
    name: `Smoke live ${slug}`,
    config: {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: { providers: { [slug]: { provider_endpoints: ["WS /v1/live/sessions"] } } },
    },
  });
  same(app.status, 201, "the GPT-Live app could not be made");
  live.app = checkId(app.body?.app?.id, "the GPT-Live app's id");
  const key = String(app.body?.api_key?.key ?? "");
  const response = await send(`/v2/apps/${live.app}/sessions/${slug}`, base, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-end-user-id": "smoke-live-user" },
    body: JSON.stringify({ path: "v1/live/sessions", model: "gpt-live-1" }),
  });
  await expectResponse(response, 201, "starting a GPT-Live session");
  const body = await readJson(response);
  const sessionId = checkId(body?.session_id, "the GPT-Live session's id");
  // The client names another model: the relay sets the session's. The backend may call gpt-6-luna.
  const start = JSON.stringify({
    type: "session.start",
    session: { model: "gpt-live-other", delegation: { type: "responses", responses: { model: "gpt-6-luna", tools: [{ type: "function", name: "lookup" }] } } },
  });
  const frames = await exchangeFrames(
    "/v2/relay/session",
    relay,
    [start, JSON.stringify({ type: "response.create" })],
    3,
    { authorization: `Bearer ${String(body?.ticket)}` },
    1000,
    1_000,
  );
  const started = JSON.parse(String(frames[0])) as { type?: string; session?: { model?: string } };
  same(started.type, "session.started", "the first frame from GPT-Live");
  same(started.session?.model, "gpt-live-1", "the model GPT-Live was started with");
  type Charge = {
    id: string;
    model: string | null;
    input_tokens: number | null;
    cached_input_tokens: number | null;
    cache_write_tokens: number | null;
    output_tokens: number | null;
    cost_nano: number | null;
    price_source: string;
  };
  let backend: Charge | undefined;
  let voice: Charge[] = [];
  /** OpenAI's 2 seconds at $0.05 a minute: the voice time is never billed below them. */
  const voiceFloor = 1_666_666;
  const voiceCost = () => voice.reduce((sum, charge) => sum + (charge.cost_nano ?? 0), 0);
  for (let tries = 0; tries < 30 && (backend === undefined || voiceCost() < voiceFloor); tries += 1) {
    const listed = await admin("GET", `/v2/admin/apps/${live.app}/charges?owner=${encodeURIComponent(sessionId)}`);
    same(listed.status, 200, "listing the GPT-Live session's charges");
    const charges = (listed.body?.charges ?? []) as Charge[];
    backend = charges.find((charge) => charge.id.endsWith(":backend:gpt-6-luna"));
    voice = charges.filter((charge) => charge.model === "gpt-live-1");
    if (backend === undefined || voiceCost() < voiceFloor) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  check(backend !== undefined, "the backend call was not booked apart");
  // The token columns as a call's: 781 in, of which 90 cached and 1 written.
  same(backend.input_tokens, 690, "the backend call's uncached input tokens");
  same(backend.cached_input_tokens, 90, "the backend call's cached input tokens");
  same(backend.cache_write_tokens, 1, "the backend call's cache-written tokens");
  same(backend.output_tokens, 57, "the backend call's output tokens");
  same(backend.price_source, "list_rate", "the backend call's price");
  // At gpt-6-luna's list price: 690 x $0.10, 90 cached x $0.01, 1 written x $0.125 and 57 x $0.50 a million tokens.
  same(backend.cost_nano, 98_525, "the backend call's cost");
  check(voice.length > 0 && voice.every((charge) => charge.price_source === "list_rate"), "the voice time was not billed at the list price");
  check(voiceCost() >= voiceFloor, "the voice time was billed below OpenAI's seconds");
});

test("an observed OpenAI session: the relay creates the call from the app's offer, books the side channel's usage, and ends when the call ends (step 12)", { skip, timeout: 120_000 }, async () => {
  const app = await admin("POST", "/v2/admin/apps", {
    name: `Smoke ${slug} observed`,
    config: {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/realtime/calls"] } } },
    },
  });
  same(app.status, 201, "the observed session app could not be made");
  observed.app = checkId(app.body?.app?.id, "the observed session app's id");
  observed.key = String(app.body?.api_key?.key ?? "");
  const response = await send(`/v2/apps/${observed.app}/sessions/${slug}`, base, {
    method: "POST",
    headers: { authorization: `Bearer ${observed.key}`, "content-type": "application/json", "x-end-user-id": "smoke-observed-user" },
    body: JSON.stringify({ path: "v1/realtime/calls", model: "gpt-realtime" }),
  });
  await expectResponse(response, 201, "starting an observed session");
  const body = await readJson(response);
  const sessionId = checkId(body?.session_id, "the observed session's id");
  const relayUrl = new URL(String(body?.relay_url));
  same(relayUrl.protocol, "https:", "an observed session's relay address");
  same(relayUrl.host, new URL(relay).host, "the observed session's relay address is not this deployment's relay");
  const form = new FormData();
  form.set("sdp", "v=0\r\no=smoke 1 1 IN IP4 0.0.0.0\r\ns=smoke offer\r\nt=0 0\r\n");
  form.set("session", JSON.stringify({ type: "realtime", instructions: "Smoke check." }));
  const offered = await send(relayUrl.pathname, relayUrl.origin, { method: "POST", headers: { authorization: `Bearer ${String(body?.ticket)}` }, body: form });
  await expectResponse(offered, 201, "posting the offer to the relay");
  same(offered.headers.get("content-type"), "application/sdp", "the answer's type");
  check((await offered.text()).startsWith("v=0"), "the relay's answer is not the provider's SDP");
  // The mock's call reports one answer on the side channel, then ends; attaching again gets 404, and the session ends.
  type Charge = { kind: string; input_tokens: number | null; output_tokens: number | null; cost_nano: number | null; price_source: string };
  let charges: Charge[] = [];
  for (let tries = 0; tries < 45; tries += 1) {
    const listed = await admin("GET", `/v2/admin/apps/${observed.app}/charges?owner=${encodeURIComponent(sessionId)}`);
    same(listed.status, 200, "listing the observed session's charges");
    charges = (listed.body?.charges ?? []) as Charge[];
    if (charges.some((charge) => (charge.input_tokens ?? 0) > 0)) break;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  same(charges.reduce((sum, charge) => sum + (charge.input_tokens ?? 0), 0), 80, "the observed session's input tokens");
  same(charges.reduce((sum, charge) => sum + (charge.output_tokens ?? 0), 0), 10, "the observed session's output tokens");
  for (const charge of charges.filter((c) => (c.input_tokens ?? 0) > 0)) {
    check(charge.cost_nano === null ? charge.price_source === "unresolved" : charge.cost_nano > 0, "an observed slice with tokens was booked as free");
  }
});
