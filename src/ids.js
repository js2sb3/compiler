import {createHash} from "node:crypto";

export const sanitizeName = value => {
  const result = String(value ?? "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}_:.-]+/gu, "_")
    .replace(/^_+|_+$/g, "");
  return result || "anonymous";
};

export class IdFactory {
  constructor(seed = "js2sb3") {
    this.seed = seed;
    this.counters = new Map();
  }

  next(kind = "id", hint = "") {
    const count = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, count);
    const digest = createHash("sha1")
      .update(`${this.seed}\0${kind}\0${hint}\0${count}`)
      .digest("hex")
      .slice(0, 12);
    return `${sanitizeName(kind)}_${digest}`;
  }
}
