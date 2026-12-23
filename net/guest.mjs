// Common Node board wiring for the smoke test and loopback SSH launcher.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { personalize } from "../fullsystem/entropy.mjs";
import { createBoard } from "../fullsystem/host.mjs";
import { createDevices } from "../fullsystem/virtio.mjs";
import { createNetwork } from "./backend.mjs";
import { serveNetwork } from "./server.mjs";

const file = (name) => readFileSync(new URL("../build/" + name, import.meta.url));

export async function guest(profile, online) {
  const dtb = process.env.BOARD_DTB
    ? readFileSync(process.env.BOARD_DTB)
    : file(profile ? "distros-native/" + profile + ".dtb" : "fullsystem/board.dtb");
  if (profile) personalize(dtb);
  let server, origin;
  if (online) {
    server = createServer(async (req, res) => {
      if (!(await serveNetwork(req, res, true))) res.writeHead(404).end();
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
  }
  const network = createNetwork({ origin });
  function close() {
    network.close();
    server?.close();
    server?.closeAllConnections();
  }
  try {
    const board = await createBoard({
      image: file("fullsystem/Image"),
      dtb,
      wasm: process.env.BOARD_WASM ? readFileSync(process.env.BOARD_WASM) : file("fullsystem/board.wasm"),
      initramfs: file(profile ? "distros-native/" + profile + ".cpio" : "fullsystem/initramfs.cpio"),
      initrdOffsetMiB: profile ? 56 : 96,
      devices: createDevices({ network }),
    });
    return { board, network, close };
  } catch (error) {
    close();
    throw error;
  }
}

export function startSSH(text) {
  const key = text.trim().match(/^(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})(?: [^\r\n]*)?$/)?.[1];
  if (!key) throw Error("Expected one OpenSSH Ed25519 public key");
  return [
    "mkdir -p .ssh",
    "echo '" + key + "' >.ssh/authorized_keys",
    "start-ssh",
    "for i in 1 2 3 4 5; do grep -q ':0016 .* 0A ' /proc/net/tcp && { echo ssh-listening; break; }; sleep 1; done",
  ];
}

export function knownHost(serial, port) {
  if (!serial.includes("\nssh-listening")) throw Error("Guest SSH did not start");
  const key = serial.match(/Public key portion is:\s+(ssh-ed25519 [A-Za-z0-9+/=]+)/)?.[1];
  if (!key) throw Error("Missing guest host key");
  return (port === 22 ? "127.0.0.1" : "[127.0.0.1]:" + port) + " " + key + "\n";
}
