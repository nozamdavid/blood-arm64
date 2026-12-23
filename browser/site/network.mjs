// Expose only named HTTP routes. No host socket or inbound network access.
export function network(fetchRoutes, origin) {
  const routes = {
    "vm.local": () => new Response("Blood ARM64 network online\n"),
  };
  for (const host of ["dl-cdn.alpinelinux.org", "deb.debian.org", "security.debian.org"]) {
    routes[host] = origin + "/mirror/" + host;
  }
  return fetchRoutes(undefined, routes);
}
