import { timingSafeEqual } from "node:crypto";

// Workers implements crypto.subtle.timingSafeEqual. Node's Web Crypto, which
// Vitest runs on, does not. Install Node's primitive so tests call the same
// method the Worker does, including its throw on unequal lengths.
const subtle = crypto.subtle as SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
};

if (typeof subtle.timingSafeEqual !== "function") {
  const bytes = (v: ArrayBuffer | ArrayBufferView) =>
    v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  subtle.timingSafeEqual = (a, b) => timingSafeEqual(bytes(a), bytes(b));
}
