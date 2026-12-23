import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setImmediate, setTimeout } from "node:timers/promises";
import { guest, knownHost, startSSH } from "./guest.mjs";
import { forwardSSH } from "./server.mjs";

const { values } = parseArgs({
  options: {
    key: { type: "string" },
    port: { type: "string", default: "2222" },
    debian: { type: "boolean" },
    online: { type: "boolean" },
  },
});
if (!values.key) throw Error("Usage: node net/ssh.mjs --key id_ed25519.pub [--port 2222] [--debian] [--online]");
const commands = startSSH(readFileSync(values.key, "utf8"));
const { board, network, close } = await guest(values.debian ? "debian" : "alpine", values.online);
let listener,
  dir,
  stopped = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopped = true;
  });
try {
  let serial = "",
    sent = 0;
  while (!stopped) {
    const r = board.run(500000, true);
    process.stdout.write(r.output);
    if (r.poweredOff) break;
    if (!listener) {
      serial += r.output;
      if (serial.split("blood-arm64 # ").length > sent + 1) {
        if (sent < commands.length) board.input(commands[sent++] + "\r");
        else {
          listener = await forwardSSH(network, Number(values.port));
          const { port } = listener.address();
          dir = mkdtempSync(join(tmpdir(), "blood-ssh-"));
          const hosts = dir + "/known_hosts";
          writeFileSync(hosts, knownHost(serial, port));
          console.log("\nRun in another terminal. Ctrl+C here stops the guest.");
          console.log(
            `ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile='${hosts}' -p ${port} root@127.0.0.1`,
          );
        }
      }
    }
    if (r.waitMs) await setTimeout(r.waitMs);
    else await setImmediate();
  }
} finally {
  listener?.close();
  close();
  if (dir) rmSync(dir, { recursive: true, force: true });
}
