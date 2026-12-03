import assert from "node:assert/strict";
import test from "node:test";
import { agent, connect } from "../Magpie-Rhino/rhino9-ai.agent.js";

const selection = () => ({
  gateway: { url: "http://127.0.0.1:8787/", key: "test-key" },
  model: { id: "provider/model/x" },
});

test("keeps the Marketplace identity and uses the MikiRhino configuration", () => {
  assert.deepEqual(agent, {
    id: "rhino9-ai", name: "Magpie-Rhino",
    icon: agent.icon,
    dir: "~/.config/miki-rhino",
    config: "~/.config/miki-rhino/magpie-connection.json",
    format: "json", model: "model", ua: [], notice: agent.notice,
  });
  assert.ok(agent.icon.startsWith("data:image/svg+xml;base64,"));
  const decodedIcon = Buffer.from(agent.icon.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8");
  assert.match(decodedIcon, /^<svg[\s>].*<\/svg>$/s);
  for (const text of ["MikiRhino", "8.20+", "Rhino 9", "PackageManager", "miki-rhino", "https://github.com/mikidaren/MikiRhino/releases", "RhinoAI", "_MCPStart"]) {
    assert.ok(agent.notice.includes(text));
  }
  assert.match(agent.notice, /[\u4e00-\u9fff]/u);
});

test("connects cleanly inside a moejs-like sandbox without global URL or explicit model", () => {
  const originalUrl = globalThis.URL;
  globalThis.URL = undefined;
  try {
    assert.deepEqual(connect({
      gateway: { url: "http://127.0.0.1:3425", v1: "http://127.0.0.1:3425/v1", key: "test-key" },
    }), {
      baseUrl: "http://127.0.0.1:3425/v1",
      gatewayUrl: "http://127.0.0.1:3425",
      apiKey: "test-key",
    });

    assert.deepEqual(connect({
      gateway: { url: "HTTPS://GATEWAY.EXAMPLE:443/root///", v1: "HTTPS://API.EXAMPLE:443/custom/openai/v1///", key: "test-key" },
      model: null,
    }), {
      baseUrl: "https://api.example/custom/openai/v1",
      gatewayUrl: "https://gateway.example/root",
      apiKey: "test-key",
    });

    assert.deepEqual(connect({
      gateway: { v1: "http://[::1]:3425/v1/", key: "test-key" },
      model: { id: "auto/deepseek-v4.1-flash" },
    }), {
      baseUrl: "http://[::1]:3425/v1",
      gatewayUrl: "http://[::1]:3425",
      apiKey: "test-key",
    });

    assert.throws(() => connect({
      gateway: { url: "http://user:secret@127.0.0.1:3425", key: "do-not-leak" },
    }), error => !error.message.includes("secret") && !error.message.includes("do-not-leak") && /URL/.test(error.message));
  } finally {
    globalThis.URL = originalUrl;
  }
});

test("normalizes a root gateway and retains its API key", () => {
  assert.deepEqual(connect(selection()), {
    baseUrl: "http://127.0.0.1:8787/v1", gatewayUrl: "http://127.0.0.1:8787", apiKey: "test-key",
  });
});

test("honors an explicit v1 prefix and normalizes both trailing slashes and the root", () => {
  const input = selection();
  input.gateway.url = "https://GATEWAY.example:443/root///";
  input.gateway.v1 = "https://API.example:443/custom/openai/v1///";
  assert.deepEqual(connect(input), {
    baseUrl: "https://api.example/custom/openai/v1", gatewayUrl: "https://gateway.example/root", apiKey: "test-key",
  });
});

test("preserves path prefixes and an existing v1 suffix", () => {
  for (const [url, baseUrl] of [
    ["https://example.test/tenant/", "https://example.test/tenant/v1"],
    ["https://example.test/tenant/v1/", "https://example.test/tenant/v1"],
  ]) {
    const input = selection();
    input.gateway.url = url;
    assert.equal(connect(input).baseUrl, baseUrl);
  }
});

test("leaves slash model IDs and custom route groups byte-for-byte unchanged", () => {
  for (const id of ["provider/model/x", "group/smart-split", "auto/balanced"]) {
    const input = selection();
    input.model = Object.freeze({ id });
    Object.freeze(input.gateway);
    Object.freeze(input);
    assert.deepEqual(connect(input), {
      baseUrl: "http://127.0.0.1:8787/v1", gatewayUrl: "http://127.0.0.1:8787", apiKey: "test-key",
    });
    assert.equal(input.model.id, id);
    assert.equal(agent.model, "model");
  }
});

test("rejects incomplete or wrongly typed selections without returning partial config", () => {
  for (const value of [undefined, null, 42, "model", {}, { gateway: {} }, { model: { id: "default" } }]) {
    assert.throws(() => connect(value), /select|选择/i);
  }
  for (const [field, value] of [
    ["url", ""], ["url", "   "], ["url", 12],
    ["key", ""], ["key", "\t"], ["key", {}],
    ["model", ""], ["model", "\n"], ["model", 1],
  ]) {
    const input = selection();
    if (field === "model") input.model.id = value;
    else input.gateway[field] = value;
    assert.throws(() => connect(input), /select|选择|URL/i);
  }
});

test("rejects unsafe or malformed gateway URLs without echoing credentials", () => {
  const unsafeUrls = [
    "file:///etc/passwd", "javascript:alert(1)", "ftp://example.test", "not a URL",
    "http://user:secret@example.test", "https://user@example.test", "https://@example.test",
    "http://127.0.0.1:8787/\n", "https://exa\tmple.test", "https://example.test/\u007f",
    "https://example.test/\u0085", "http:\\example.test", "https://example.test\\evil",
    "https://example.test?token=secret", "https://example.test/#secret",
  ];
  for (const field of ["url", "v1"]) {
    for (const url of unsafeUrls) {
      const input = selection();
      input.gateway[field] = url;
      input.gateway.key = "do-not-echo-this-key";
      assert.throws(() => connect(input), error => {
        assert.match(error.message, /URL/);
        assert.ok(!error.message.includes("secret"));
        assert.ok(!error.message.includes(input.gateway.key));
        return true;
      });
    }
  }
  for (const v1 of ["", " ", null, 123]) {
    const input = selection();
    input.gateway.v1 = v1;
    assert.throws(() => connect(input), /URL/);
  }
});
