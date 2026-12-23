// The template deliberately has no rng-seed. Supply fresh bytes only at boot.
export function personalize(dtb) {
  function replace(marker, value) {
    const bytes = new TextEncoder().encode(marker);
    const offset = dtb.findIndex((b, i) => b === bytes[0] && bytes.every((v, j) => dtb[i + j] === v));
    if (offset < 0 || bytes.length !== value.length) throw Error("Unexpected device tree template");
    dtb.set(value, offset);
  }
  const encode = s => new TextEncoder().encode(s);
  replace("1700000000", encode(String(Math.floor(Date.now() / 1000))));
  replace("xxx-seed", encode("rng-seed"));
  replace("blood-random-placeholder-32-byte", crypto.getRandomValues(new Uint8Array(32)));
  return dtb;
}
