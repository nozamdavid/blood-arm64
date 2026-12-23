# Standalone ARM64 networking

The Blood board's [VirtIO device](../fullsystem/virtio.md) exchanges Ethernet
frames with [backend.mjs](backend.mjs) in Node or a browser worker. The
backend is a small user-mode IPv4 endpoint and stream proxy. It needs no
native modules, TAP interface, privileges, unkernel or external emulator.

## Try it

Run from the repository root with Node 22 or newer. The first test needs
only Node. For the others build the [board](../fullsystem/README.md) and,
for distribution tests, run `bash distros/build.sh alpine debian`.

```sh
node --test net/test.mjs
node net/boot.mjs
node net/boot.mjs --ssh
node net/boot.mjs --alpine --online --ssh
node net/boot.mjs --debian --online --ssh
```

The boot test checks real guest ping, DNS and HTTP. The online tests use
an ephemeral loopback relay and fetch Debian Release metadata. Alpine
uses apk over guest TLS to install and run tree. Debian uses APT's
apt-helper to download an arm64 package with a pinned SHA-256, then
installs it with dpkg and runs tree. The SSH tests need OpenSSH's ssh
and ssh-keygen, use a throwaway key pair and check that the remote
`uname -m` returns `aarch64`. Set `BOARD_WASM` or `BOARD_DTB` to test
alternate builds with matching guest images.

## SSH into an ephemeral guest

```sh
node net/ssh.mjs --key ~/.ssh/id_ed25519.pub --port 2222
```

Pass a single **public** OpenSSH Ed25519 key. The launcher boots Alpine,
installs that key in guest RAM, starts Dropbear with password login disabled,
and listens on 127.0.0.1 only. Use `--debian` for Debian, `--port 0` for a
free port, and `--online` for package access. Run the printed SSH command
in another terminal. It pins the per-boot host key read from the guest
console. Add `-i /path/to/private-key` to the SSH client if needed. The
launcher never needs the private key. Ctrl+C stops the VM and removes
the temporary known_hosts file. This launcher has no persistent disk.

To embed the forwarder, call `await forwardSSH(network, port)` from
[server.mjs](server.mjs). It returns a Node TCP server. Call
`server.close()` and `network.close()` on shutdown. Only guest port 22
is forwarded. Browser workers cannot request a host listener.

## Attach to a board

```js
import { createNetwork } from "./net/backend.mjs";
import { createDevices } from "./fullsystem/virtio.mjs";
import { createBoard } from "./fullsystem/host.mjs";

const network = createNetwork();
const devices = createDevices({ network });
const board = await createBoard({ wasm, image, dtb, initramfs, devices });
```

Call `board.run()` in slices and yield to the event loop between slices.
The synchronous `network.send(frame)` and `network.receive()` exchange
Uint8Arrays. An empty queue returns undefined. The optional `wake`
callback schedules an earlier slice when the first reply arrives.
Avoid re-entering the board from the callback. Live connections and
queued packets stay outside snapshots. Close the backend when replacing
the board, then reconnect after restoring.

The distribution init scripts configure the interface. For a minimal
guest without network setup, run the following in the guest.

```sh
ip link set eth0 up
ip addr add 10.0.2.15/24 dev eth0
ip route add default via 10.0.2.2
echo nameserver 10.0.2.3 >/etc/resolv.conf
ping -c 1 10.0.2.2
wget -qO- http://vm.local/
```

The NIC MAC is `02:00:00:00:00:02`. ARP, echo requests to the gateway
and DNS server, UDP DNS and HTTP on vm.local work offline. The server
returns `Blood ARM64 network ready`. Unknown names return NXDOMAIN.
There is no general Internet routing, host DNS forwarding, DHCP, IPv6,
fragment reassembly or external ICMP. TCP assumes an in-order local
link and a 1500-byte MTU. The queue holds 256 frames, with up to 16
live TCP connections and 24 unacknowledged data segments per connection.

## Optional package relay

For the local browser build start `BLOOD_NETWORK=1 node browser/serve.mjs`
and enable online access for the board. A static site can run the
offline network alone. For a custom host pass the loopback HTTP origin
to `createNetwork({ origin, wake })`. In the HTTP handler insert
`if (await serveNetwork(req, res)) return;` before filtering out POST.
The function handles only `/_blood/net/` routes. It defaults to disabled
unless the environment flag is set. The Node launcher instead passes an
explicit third argument of true on its private ephemeral server.

The relay accepts same-origin loopback requests with a custom header.
Any local process could reproduce those headers. Enable it only on a
trusted machine. Mirror names map to synthetic guest addresses. The
server resolves a fixed name and connects directly to a checked public
IPv4 address on port 443, excluding local interface subnets and
[special-purpose ranges](https://www.iana.org/assignments/iana-ipv4-special-registry/).
No guest-provided IP or port reaches the host socket API.

| Mirror | Paths for guest HTTP GET and HEAD |
| --- | --- |
| dl-cdn.alpinelinux.org | /alpine/ |
| deb.debian.org | /debian/ and /debian-security/ |
| security.debian.org | /debian-security/ |

Guest HTTP uses a fresh host HTTPS request without cookies, forwarded
guest headers or redirects. Responses close the guest connection after
one request. Guest HTTPS requires a complete TLS ClientHello in one
record with the matching mirror SNI. Encrypted bytes then pass through
unchanged. The guest checks certificates and needs a current clock and
CA store. The relay cannot inspect or filter encrypted paths or HTTP
headers inside guest TLS. Keep package signature checks enabled.

An Alpine example using only the main repository is shown below.

```sh
apk add --no-cache --repositories-file /dev/null -X https://dl-cdn.alpinelinux.org/alpine/v3.22/main tree
tree --version
```
