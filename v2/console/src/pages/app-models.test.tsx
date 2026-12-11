import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import { AppDetailPage } from "./app-detail";
import { customEndpointChoices, rewriteProblems } from "./app-models";
import { appServer } from "@/test/app-server";
import { testApp } from "@/test/fixtures";
import { renderAuthenticated } from "@/test/render";
import { chooseOption } from "@/test/select";

const connection = (id: string, type: string, slug: string) => ({
  id, type, slug, name: slug, status: "active", secretHint: "abcd", baseUrl: null, pricing: null, revision: 1,
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
});

const PROVIDERS = {
  "/v2/admin/providers": {
    providers: [
      connection("p1", "openai", "openai"),
      connection("p2", "openai", "openai-eu"),
      connection("p3", "anthropic", "anthropic"),
      connection("p4", "gemini", "gemini"),
      connection("p5", "gemini", "gemini-eu"),
    ],
  },
};

function appWith(config: Record<string, unknown>) {
  return testApp({ config: { ...testApp().config, ...config } });
}

function renderTab(tab: string) {
  return renderAuthenticated(
    <Routes>
      <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
    </Routes>,
    { route: `/apps/my-app/${tab}` },
  );
}

/** The field a label names: its label, input and any problem said under it. */
const fieldOf = (label: string | HTMLElement) =>
  (typeof label === "string" ? screen.getByLabelText(label) : label).closest("div.space-y-2") as HTMLElement;

/** The problems said on the page: alerts with words, leaving out the suggestion list's empty announcer. */
const problemsShown = () => screen.queryAllByRole("alert").filter((alert) => alert.textContent !== "");

/**
 * Tries to save, as a person would: true when nothing was saved because the form has problems. Save then
 * shows every problem, and the save bar stays.
 */
async function trySave(): Promise<boolean> {
  const button = screen.queryByRole("button", { name: "Save changes" });
  if (button === null || button.hasAttribute("disabled")) return true;
  await userEvent.click(button);
  // Problems show at once, as the click is handled; a save would have gone on its way instead.
  return screen.queryByRole("button", { name: "Save changes" }) !== null && problemsShown().length > 0;
}

/** Fills a field at once: typing it key by key re-renders the whole form for each key. */
async function fill(field: HTMLElement, text: string) {
  await userEvent.click(field);
  await userEvent.paste(text);
}

/** Saves, and waits until the save went through and the form is clean again, its save bar gone. */
async function saveAndSettle(done: string) {
  const saved = vi.spyOn(toast, "success");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(saved).toHaveBeenCalledWith(done));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
}

/** Opens the Custom Endpoints tab with every stored Custom Endpoint's row open, as a person would to edit them. */
async function renderCustomEndpoints() {
  const view = renderTab("custom-endpoints");
  await screen.findByRole("button", { name: "Add endpoint" });
  for (const edit of screen.queryAllByRole("button", { name: /^Edit / })) await userEvent.click(edit);
  return view;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rewriteProblems and customEndpointChoices", () => {
  it("asks for both sides of every rewrite, once per model, within the contract's limits, each under its own row", () => {
    expect(rewriteProblems([{ from: "a", to: "b" }])).toEqual([undefined]);
    expect(rewriteProblems([{ from: "a", to: "b" }, { from: "a2", to: "" }])).toEqual([undefined, "Fill in both models, or remove the row."]);
    expect(rewriteProblems([{ from: "a", to: "b" }, { from: " a ", to: "c" }])).toEqual([undefined, "a is rewritten twice. Keep one row for it."]);
    expect(rewriteProblems([{ from: "x", to: "y" }, { from: "a", to: "m".repeat(201) }])[1]).toBeTruthy();
  });

  it("offers only the provider endpoints a Custom Endpoint can use", () => {
    const endpoints = customEndpointChoices({ type: "openai" });
    expect(endpoints).toContain("POST /v1/chat/completions");
    // A live session has no API style a Custom Endpoint speaks.
    expect(endpoints).not.toContain("WS /v1/realtime");
    // A path v1 served by its shape alone, which OpenAI does not document, is not offered.
    expect(endpoints).not.toContain("POST /chat/completions");
  });

  it("offers a custom provider's path only where a Custom Endpoint can use it, as the gateway judges it", () => {
    const custom = (path: string) => ({ type: "custom", baseUrl: "https://llm.example.test", passthrough: [{ method: "POST" as const, path, style: "openai-chat" as const }] });
    expect(customEndpointChoices(custom("v1/chat/{deployment}/completions"))).toEqual([]);
    expect(customEndpointChoices(custom("v1/chat/completions"))).toEqual(["POST /v1/chat/completions"]);
  });
});

describe("Rewrites tab", () => {
  it("adds the first rewrite as one operation, and the saved form is clean", async () => {
    const server = appServer(testApp());
    renderTab("rewrites");

    await userEvent.click(await screen.findByRole("button", { name: "Add rewrite" }));
    // A new row says nothing until it is left, or a save is tried.
    expect(problemsShown()).toEqual([]);
    await fill(screen.getByLabelText("Rewrite 1 source model"), "house-model");
    expect(problemsShown()).toEqual([]);
    expect(await trySave()).toBe(true);
    expect(problemsShown().map((alert) => alert.textContent)).toEqual(["Fill in both models, or remove the row."]);
    await fill(screen.getByLabelText("Rewrite 1 target model"), "gpt-5.5-mini");
    await saveAndSettle("Rewrites saved");

    expect(server.patches).toEqual([
      { revision: 2, operations: [{ op: "add", path: "/config/routing/model_rewrites", value: { "house-model": "gpt-5.5-mini" } }] },
    ]);
    expect((screen.getByLabelText("Rewrite 1 target model") as HTMLInputElement).value).toBe("gpt-5.5-mini");
  });

  it("removes the field once the last rewrite is removed", async () => {
    const server = appServer(appWith({ routing: { ...testApp().config.routing, model_rewrites: { a: "b" } } }));
    renderTab("rewrites");

    await userEvent.click(await screen.findByRole("button", { name: "Remove rewrite 1" }));
    await saveAndSettle("Rewrites saved");

    expect(server.patches[0]!.operations).toEqual([{ op: "remove", path: "/config/routing/model_rewrites" }]);
  });

  it("shows a refusal whose path holds a model name with a colon", async () => {
    const server = appServer(appWith({ routing: { ...testApp().config.routing, model_rewrites: { "openai/gpt-4o:free": "gpt-a" } } }));
    server.state.refuse = { status: 400, code: "invalid_request", message: "config.routing.model_rewrites.openai/gpt-4o:free: gpt-b has no price" };
    renderTab("rewrites");

    const target = await screen.findByLabelText("Rewrite 1 target model");
    await userEvent.clear(target);
    await userEvent.type(target, "gpt-b");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText("gpt-b has no price")).toBeTruthy();
  });

  it("suggests the models of the providers the app uses, one per field", async () => {
    const prices = {
      openai: { "gpt-a": { kind: "text", input: 1, output: 2 }, "gpt-b": { kind: "text", input: 1, output: 2 } },
      anthropic: { "claude-a": { kind: "text", input: 1, output: 2 } },
    };
    const server = appServer(testApp(), { ...PROVIDERS, "/v2/admin/prices": { prices } });
    renderTab("rewrites");

    await userEvent.click(await screen.findByRole("button", { name: "Add rewrite" }));
    await userEvent.click(screen.getByLabelText("Rewrite 1 source model"));
    // Only openai is allowed for this app, so claude-a is not offered.
    const offered = await screen.findAllByRole("option");
    expect(offered.map((option) => option.textContent)).toEqual(["gpt-a", "gpt-b"]);
    await userEvent.type(screen.getByLabelText("Rewrite 1 source model"), "a");
    await userEvent.click(screen.getByRole("option", { name: "gpt-a" }));
    expect((screen.getByLabelText("Rewrite 1 source model") as HTMLInputElement).value).toBe("gpt-a");
    // Any other model can still be typed.
    await fill(screen.getByLabelText("Rewrite 1 target model"), "house-model");
    await saveAndSettle("Rewrites saved");

    expect(server.patches[0]!.operations).toEqual([{ op: "add", path: "/config/routing/model_rewrites", value: { "gpt-a": "house-model" } }]);
  });
});

describe("Custom Endpoints tab", () => {
  const QUICK = { provider: "openai", provider_endpoint: "POST /v1/responses", model: "gpt-5.5-mini", fallback: [] };

  it("names each endpoint by its slug alone, its address on hover, and opens it from anywhere on its header", async () => {
    appServer(appWith({ custom_endpoints: { quick: QUICK } }), PROVIDERS);
    renderTab("custom-endpoints");

    const slug = await screen.findByText("/quick");
    expect(slug.getAttribute("aria-description")).toBe(`POST ${window.location.origin}/v2/apps/my-app/endpoints/quick`);
    // No summary line: what it calls is in its settings.
    expect(screen.queryByText(/openai\.responses/)).toBeNull();
    await userEvent.click(slug);
    expect(screen.getByRole("button", { name: "Edit quick" }).getAttribute("aria-expanded")).toBe("true");
    expect((screen.getByLabelText("Model") as HTMLInputElement).value).toBe("gpt-5.5-mini");
    await userEvent.click(slug);
    expect(screen.queryByLabelText("Model")).toBeNull();
  });

  it("suggests the provider's models that fit the operation, and names one as the field's example", async () => {
    const prices = {
      openai: {
        "gpt-a": { kind: "text", input: 1, output: 2 },
        "gpt-b": { kind: "text", input: 1, output: 2 },
        "voice-a": { kind: "speech", input: 1, output: 2 },
      },
      anthropic: { "claude-a": { kind: "text", input: 1, output: 2 } },
    };
    appServer(appWith({ custom_endpoints: { quick: { ...QUICK, model: "" } } }), { ...PROVIDERS, "/v2/admin/prices": { prices } });
    renderTab("custom-endpoints");

    await userEvent.click(await screen.findByText("/quick"));
    const model = screen.getByLabelText("Model") as HTMLInputElement;
    await waitFor(() => expect(model.placeholder).toBe("gpt-a"));
    await userEvent.click(model);
    // A speech model does not answer a Responses call, and another provider's models are not offered.
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["gpt-a", "gpt-b"]);
    await userEvent.click(screen.getByRole("option", { name: "gpt-b" }));
    expect(model.value).toBe("gpt-b");
  });

  it("suggests a fallback's models from its own provider, and names one as the field's example", async () => {
    const prices = {
      openai: { "gpt-a": { kind: "text", input: 1, output: 2 } },
      anthropic: { "claude-a": { kind: "text", input: 1, output: 2 }, "claude-b": { kind: "text", input: 1, output: 2 } },
    };
    appServer(appWith({ custom_endpoints: { quick: QUICK } }), { ...PROVIDERS, "/v2/admin/prices": { prices } });
    renderTab("custom-endpoints");

    await userEvent.click(await screen.findByText("/quick"));
    await userEvent.click(screen.getByRole("button", { name: "Add fallback" }));
    // The fallback's own fields, by their ids: the endpoint has a Provider and a Model too.
    await chooseOption(document.querySelector<HTMLElement>('[id^="fallback-provider-"]')!, "anthropic");
    const model = document.querySelector<HTMLInputElement>('[id^="fallback-model-"]')!;
    await waitFor(() => expect(model.placeholder).toBe("claude-a"));
    await userEvent.click(model);
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["claude-a", "claude-b"]);
    await userEvent.click(screen.getByRole("option", { name: "claude-b" }));
    expect(model.value).toBe("claude-b");
  });

  it("opens an endpoint with a problem when a save is tried", async () => {
    appServer(appWith({ custom_endpoints: { quick: QUICK } }), PROVIDERS);
    renderTab("custom-endpoints");

    await userEvent.click(await screen.findByText("/quick"));
    await userEvent.clear(screen.getByLabelText("Model"));
    await userEvent.click(screen.getByRole("button", { name: "Edit quick" }));
    expect(screen.queryByLabelText("Model")).toBeNull();
    expect(await trySave()).toBe(true);
    expect(within(fieldOf("Model")).getByRole("alert")).toBeTruthy();
  });

  it("adds a Custom Endpoint with parameters, a cap and a fallback, as one operation", async () => {
    const server = appServer(testApp(), PROVIDERS);
    await renderCustomEndpoints();

    await userEvent.click(await screen.findByRole("button", { name: "Add endpoint" }));
    await fill(screen.getByLabelText("Slug"), "summarize");
    await chooseOption("Provider", "openai");
    // No operation is picked for the person, and a try to save says so.
    expect(await trySave()).toBe(true);
    expect(within(fieldOf(screen.getByRole("combobox", { name: "Provider endpoint" }))).getByRole("alert").textContent).toBe("Choose a provider endpoint.");
    await chooseOption("Provider endpoint", "POST /v1/chat/completions");
    await fill(screen.getByLabelText("Model"), "gpt-5.5-mini");
    await fill(screen.getByLabelText("Max output tokens"), "500");
    await fill(screen.getByLabelText("Parameters"), '{"temperature": 0.2}');
    await userEvent.click(screen.getByRole("button", { name: "Add fallback" }));
    await chooseOption(screen.getAllByRole("combobox", { name: "Provider" })[1]!, "anthropic");
    await fill(screen.getAllByLabelText("Model")[1]!, "claude-haiku-5-5");
    await saveAndSettle("Custom endpoints saved");

    expect(server.patches).toEqual([
      {
        revision: 2,
        operations: [
          {
            op: "add",
            path: "/config/custom_endpoints",
            value: {
              summarize: {
                provider: "openai",
                provider_endpoint: "POST /v1/chat/completions",
                model: "gpt-5.5-mini",
                max_output_tokens: 500,
                params: { temperature: 0.2 },
                fallback: [{ provider: "anthropic", model: "claude-haiku-5-5" }],
              },
            },
          },
        ],
      },
    ]);
  });

  it("saves only the field changed, leaving other Custom Endpoints and a stored empty fallback list alone", async () => {
    const server = appServer(appWith({ custom_endpoints: { quick: QUICK, other: { provider: "openai", provider_endpoint: "POST /v1/chat/completions", model: "gpt-a" } } }), PROVIDERS);
    await renderCustomEndpoints();

    const model = (await screen.findAllByLabelText("Model"))[0]!;
    await userEvent.clear(model);
    await fill(model, "gpt-5.5");
    await saveAndSettle("Custom endpoints saved");

    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/custom_endpoints/quick/model", value: "gpt-5.5" }]);
    expect((server.state.app.config as { custom_endpoints: unknown }).custom_endpoints).toEqual({
      quick: { ...QUICK, model: "gpt-5.5" },
      other: { provider: "openai", provider_endpoint: "POST /v1/chat/completions", model: "gpt-a" },
    });
  });

  it("keeps the operation when the new provider has it too", async () => {
    const server = appServer(appWith({ custom_endpoints: { quick: QUICK } }), PROVIDERS);
    await renderCustomEndpoints();

    await screen.findByLabelText("Model");
    await chooseOption("Provider", "openai-eu");
    expect(screen.getByRole("combobox", { name: "Provider endpoint" }).textContent).toContain("/v1/responses");
    await saveAndSettle("Custom endpoints saved");

    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/custom_endpoints/quick/provider", value: "openai-eu" }]);
  });

  it("keeps a fallback's named operation when its new provider offers it too", async () => {
    const endpoint = { provider: "gemini", provider_endpoint: "POST /v1/models/{model}:generateContent", model: "gemini-a", fallback: [{ provider: "gemini", provider_endpoint: "POST /v1/models/{model}:generateContent", model: "gemini-b" }] };
    const server = appServer(appWith({ custom_endpoints: { quick: endpoint } }), PROVIDERS);
    await renderCustomEndpoints();

    await screen.findAllByLabelText("Model");
    await chooseOption(screen.getAllByRole("combobox", { name: "Provider" })[1]!, "gemini-eu");
    expect(screen.getByRole("combobox", { name: "Endpoint" }).textContent).toContain("/v1/models/{model}:generateContent");
    await saveAndSettle("Custom endpoints saved");

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/custom_endpoints/quick/fallback", value: [{ provider: "gemini-eu", provider_endpoint: "POST /v1/models/{model}:generateContent", model: "gemini-b" }] },
    ]);
  });

  it("leaves the operation to choose when the new provider does not have it, never another API", async () => {
    const server = appServer(appWith({ custom_endpoints: { quick: { provider: "openai", provider_endpoint: "POST /v1/chat/completions", model: "gpt-a" } } }), PROVIDERS);
    await renderCustomEndpoints();

    await screen.findByLabelText("Model");
    await chooseOption("Provider", "anthropic");
    expect(await trySave()).toBe(true);
    expect(within(fieldOf(screen.getByRole("combobox", { name: "Provider endpoint" }))).getByRole("alert").textContent).toBe("Choose a provider endpoint.");

    await chooseOption("Provider endpoint", "POST /v1/messages");
    await saveAndSettle("Custom endpoints saved");
    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/custom_endpoints/quick/provider", value: "anthropic" },
      { op: "replace", path: "/config/custom_endpoints/quick/provider_endpoint", value: "POST /v1/messages" },
    ]);
  });

  it("keeps a fallback's named operation through a provider that lacks it, asking for a choice, and finds it again on the way back", async () => {
    const endpoint = { provider: "openai", provider_endpoint: "POST /v1/images/generations", model: "gpt-image", fallback: [{ provider: "openai", provider_endpoint: "POST /v1/images/edits", model: "gpt-image-2" }] };
    appServer(appWith({ custom_endpoints: { quick: endpoint } }), PROVIDERS);
    await renderCustomEndpoints();

    await screen.findAllByLabelText("Model");
    const fallbackProvider = () => screen.getAllByRole("combobox", { name: "Provider" })[1]!;
    await chooseOption(fallbackProvider(), "anthropic");
    expect(screen.getByRole("combobox", { name: "Endpoint" }).textContent).toContain("/v1/images/edits");
    expect(await trySave()).toBe(true);
    expect(screen.getByText("POST /v1/images/edits is not an endpoint of Anthropic")).toBeTruthy();

    await chooseOption(fallbackProvider(), "openai");
    expect(screen.getByRole("combobox", { name: "Endpoint" }).textContent).toContain("/v1/images/edits");
    expect(screen.queryByText(/is not an endpoint of/)).toBeNull();
    expect(await trySave()).toBe(true);
  });

  it("applies the chosen operation's rules before saving", async () => {
    appServer(appWith({ custom_endpoints: { quick: QUICK } }), PROVIDERS);
    await renderCustomEndpoints();

    await screen.findByLabelText("Model");
    await chooseOption("Provider endpoint", "POST /v1/audio/transcriptions");
    await fill(screen.getByLabelText("Parameters"), "{}");
    // Said once the field is left.
    await userEvent.tab();
    expect(within(fieldOf("Parameters")).getByRole("alert").textContent).toMatch(/takes an upload/);

    await chooseOption("Provider endpoint", "POST /v1/embeddings");
    await userEvent.clear(screen.getByLabelText("Parameters"));
    await userEvent.type(screen.getByLabelText("Max output tokens"), "100");
    await userEvent.tab();
    expect(within(fieldOf("Max output tokens")).getByRole("alert").textContent).toMatch(/has no output to cap/);
    await userEvent.clear(screen.getByLabelText("Max output tokens"));

    await userEvent.click(screen.getByRole("button", { name: "Add fallback" }));
    await chooseOption(screen.getAllByRole("combobox", { name: "Provider" })[1]!, "anthropic");
    await fill(screen.getAllByLabelText("Model")[1]!, "claude-haiku-5-5");
    expect(await trySave()).toBe(true);
    expect(screen.getByText(/anthropic has no openai-embeddings provider endpoint/)).toBeTruthy();
  });

  it("judges only new or changed Custom Endpoints by their operation's rules", async () => {
    const legacy = { provider: "openai", provider_endpoint: "POST /v1/embeddings", model: "text-embed", max_output_tokens: 100 };
    const server = appServer(appWith({ custom_endpoints: { legacy, quick: QUICK } }), PROVIDERS);
    await renderCustomEndpoints();

    const model = (await screen.findAllByLabelText("Model"))[1]!;
    await userEvent.clear(model);
    await fill(model, "gpt-5.5");
    expect(screen.queryByText(/has no output to cap/)).toBeNull();
    await saveAndSettle("Custom endpoints saved");

    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/custom_endpoints/quick/model", value: "gpt-5.5" }]);
  });

  it("does not count parameters whose keys only moved as a change, so an older Custom Endpoint's cap does not block another's save", async () => {
    const legacy = { provider: "openai", provider_endpoint: "POST /v1/embeddings", model: "text-embed", max_output_tokens: 100, params: { b: 1, a: 2 } };
    const server = appServer(appWith({ custom_endpoints: { legacy, quick: QUICK } }), PROVIDERS);
    await renderCustomEndpoints();

    const params = (await screen.findAllByLabelText("Parameters"))[0]!;
    await userEvent.clear(params);
    await userEvent.click(params);
    await userEvent.paste('{"a": 2, "b": 1}');
    const model = screen.getAllByLabelText("Model")[1]!;
    await userEvent.clear(model);
    await fill(model, "gpt-5.5");
    expect(screen.queryByText(/has no output to cap/)).toBeNull();
    await saveAndSettle("Custom endpoints saved");

    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/custom_endpoints/quick/model", value: "gpt-5.5" }]);
  });

  it("says a rule of the contract under the field it is about, such as a model name too long", async () => {
    appServer(appWith({ custom_endpoints: { quick: QUICK } }), PROVIDERS);
    await renderCustomEndpoints();

    const model = await screen.findByLabelText("Model");
    await userEvent.clear(model);
    await userEvent.click(model);
    await userEvent.paste("m".repeat(201));

    expect(await trySave()).toBe(true);
    expect(within(fieldOf("Model")).getByRole("alert").textContent).toMatch(/200/);
  });

  it("refuses a number in the parameters too large to send", async () => {
    appServer(testApp(), PROVIDERS);
    await renderCustomEndpoints();

    await userEvent.click(await screen.findByRole("button", { name: "Add endpoint" }));
    await userEvent.click(screen.getByLabelText("Parameters"));
    await userEvent.paste('{"temperature": {"max": 1e400}}');
    await userEvent.tab();

    expect(within(fieldOf("Parameters")).getByRole("alert").textContent).toMatch(/too large to send/);
  });

  it("checks a fallback's own operation when it names one", async () => {
    const withFallback = { provider: "openai", provider_endpoint: "POST /v1/chat/completions", model: "gpt-a", fallback: [{ provider: "anthropic", provider_endpoint: "POST /v1/messages", model: "claude-haiku-5-5" }] };
    appServer(appWith({ custom_endpoints: { quick: withFallback } }), PROVIDERS);
    await renderCustomEndpoints();

    const model = (await screen.findAllByLabelText("Model"))[0]!;
    await userEvent.type(model, "-2");

    expect(await trySave()).toBe(true);
    expect(screen.getByText("POST /v1/messages is not a openai-chat endpoint; a fallback must speak the Custom Endpoint's API style")).toBeTruthy();
  });

  it("checks the name and the parameters before saving", async () => {
    appServer(testApp(), PROVIDERS);
    await renderCustomEndpoints();

    await userEvent.click(await screen.findByRole("button", { name: "Add endpoint" }));
    await fill(screen.getByLabelText("Slug"), "Bad Name");
    await fill(screen.getByLabelText("Parameters"), "not json");

    // A field just left says its problem; the rest wait for a try to save.
    expect(within(fieldOf("Slug")).getByRole("alert").textContent).toBe("Use 1 to 64 characters from a-z, 0-9 and -.");
    expect(within(fieldOf("Model")).queryByRole("alert")).toBeNull();
    expect(await trySave()).toBe(true);
    expect(within(fieldOf("Parameters")).getByRole("alert").textContent).toBe("Not valid JSON.");
    expect(within(fieldOf("Model")).getByRole("alert")).toBeTruthy();
  });

  it("shows a refusal about one Custom Endpoint's field inside that field", async () => {
    const server = appServer(appWith({ custom_endpoints: { quick: QUICK } }), PROVIDERS);
    server.state.refuse = { status: 400, code: "invalid_request", message: "config.custom_endpoints.quick.model: gpt-unknown has no price" };
    await renderCustomEndpoints();

    const model = await screen.findByLabelText("Model");
    await userEvent.clear(model);
    await fill(model, "gpt-unknown");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(within(fieldOf("Model")).queryByRole("alert")).not.toBeNull());
    expect(within(fieldOf("Model")).getByRole("alert").textContent).toBe("gpt-unknown has no price");
  });

  it("removes the field when the last Custom Endpoint is removed", async () => {
    const server = appServer(appWith({ custom_endpoints: { quick: QUICK } }), PROVIDERS);
    await renderCustomEndpoints();

    await userEvent.click(await screen.findByRole("button", { name: "Remove endpoint" }));
    await saveAndSettle("Custom endpoints saved");

    expect(server.patches[0]!.operations).toEqual([{ op: "remove", path: "/config/custom_endpoints" }]);
  });
});
