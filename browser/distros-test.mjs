import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledBoot, createImageFromKwsparse, createKernel, fetchRoutes } from "../build/browser/blood/node.mjs";
import { installDispatch } from "../build/browser/blood/_chunks/core.mjs";
import { makeDispatch } from "../build/browser/blood/dispatch.mjs";
import { images } from "./distros.mjs";
import { makeServer } from "./serve.mjs";
import { network } from "./site/network.mjs";

const load = name => readFile(new URL("../build/browser/blood/" + name, import.meta.url));
const { datadisk } = bundledBoot(new WebAssembly.Module(await load("unkernel.wasm")));
const modules = await Promise.all(["arm64.wasm", "ram.wasm"].map(load));
const server = await makeServer();
const dir = await mkdtemp(join(tmpdir(), "blood-distros-"));
const timeout = setTimeout(() => { console.error("Guest timeout"); process.exit(1); }, 120000);
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const get = (path, opts) => fetch(origin + path, opts);
  const config = await get("/machines.json");
  assert.equal(config.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.deepEqual((await config.json()).distros, images, "Run npm --prefix browser run images first");
  for (const path of ["/mirror/localhost/debian/test", "/mirror/deb.debian.org/other"]) {
    assert.equal((await get(path)).status, 403);
  }
  assert.equal((await get("/", {method: "POST"})).status, 403);
  for (const [name, image] of Object.entries(images)) {
    const path = "/images/" + name + ".erofs";
    const head = await get(path, { method: "HEAD" });
    assert.equal(head.headers.get("etag"), '"' + image.sha256 + '"');
    assert.equal(Number(head.headers.get("content-length")), image.size);
    const range = value => get(path, { headers: { Range: "bytes=" + value } });
    const data = await range("4096-8191");
    assert.equal(data.status, 206);
    assert.equal((await data.arrayBuffer()).byteLength, 4096);
    assert.equal((await range(image.size + "-")).status, 416);
    const disk = join(dir, name + ".img");
    await createImageFromKwsparse(disk, datadisk);
    for (const reboot of [false, true]) {
      const { dispatch, stats } = await makeDispatch(...modules);
      installDispatch(dispatch);
      let log = "";
      const decoder = new TextDecoder();
      const vm = await createKernel({
        memoryMiB: 512, cpus: 1, jit: false,
        distro: { kind: "http", url: origin + path, sha256: image.sha256 },
        disks: [{ kind: "file", path: disk }],
        net: network(fetchRoutes, origin),
        onOutput: chunk => { if (process.env.DEBUG) process.stderr.write(chunk); log += decoder.decode(chunk, { stream: true }); },
      });
      vm.write([
        "cat /etc/os-release", "uname -sm", "wget -qO- http://vm.local/",
        name === "alpine" ? "apk --version" : "apt --version",
        reboot ? "cat ~/boot-marker" : "test ! -e ~/boot-marker && echo saved-" + name + " > ~/boot-marker",
        "poweroff",
      ].join("; ") + "\n");
      const exit = await vm.exited;
      log = log.replaceAll("\r", "");
      assert.equal(exit.kind, "halt", exit.reason || log.slice(-1024));
      assert.equal(exit.code, 0);
      assert.match(log, name === "alpine" ? /apk-tools .*aarch64/ : /apt [\d.]+ \(arm64\)/);
      for (const line of ["Linux aarch64", "Blood ARM64 network online", ...(reboot ? ["saved-" + name] : [])]) {
        assert.ok(log.split("\n").includes(line), log.slice(-1300));
      }
      assert.match(log, /\/data is clean/);
      assert.ok(stats.blood && stats.syscalls && stats.faults);
      console.log(image.title, reboot ? "reboot" : "boot", stats.blood, "Blood instructions");
    }
  }
} finally {
  clearTimeout(timeout);
  server.close();
  await rm(dir, { recursive: true, force: true });
}
