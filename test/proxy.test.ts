import { test } from "node:test";
import assert from "node:assert/strict";
import { proxy } from "../src/proxy.ts";

const ask = (host?: string) => proxy(new Request("http://127.0.0.1:4747/api/done", { method: "POST", headers: host === undefined ? {} : { host } }));

test("requests addressed to this Mac pass", () => {
  for (const host of ["127.0.0.1:4747", "localhost:4747", "LOCALHOST", "[::1]:4747", "127.0.0.1"]) assert.equal(ask(host), undefined, host);
});

test("a site whose name points at 127.0.0.1 is refused", () => {
  for (const host of ["example.test:4747", "127.0.0.1.example.test:4747", "localhost.example.test", "example.test:127.0.0.1", "", undefined]) assert.equal(ask(host)?.status, 403, String(host));
});
