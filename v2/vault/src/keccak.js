// @ts-check
/**
 * SHA3-256 and SHAKE256 (FIPS 202), with no npm packages. X-Wing needs both
 * (`./xwing.js`), and WebCrypto has neither yet, in Workers or in browsers.
 *
 * The state is 25 lanes of 64 bits, each kept as two 32-bit halves (low,
 * high), so no BigInt is needed. Inputs here are short (a seed, a few keys),
 * so the plain loop is fast enough. Tests check it against FIPS 202's own
 * values and against another implementation.
 */

/** The 24 round constants of Keccak-f[1600], as low and high halves. */
const ROUND_CONSTANTS = [
  "0000000000000001", "0000000000008082", "800000000000808a", "8000000080008000",
  "000000000000808b", "0000000080000001", "8000000080008081", "8000000000008009",
  "000000000000008a", "0000000000000088", "0000000080008009", "000000008000000a",
  "000000008000808b", "800000000000008b", "8000000000008089", "8000000000008003",
  "8000000000008002", "8000000000000080", "000000000000800a", "800000008000000a",
  "8000000080008081", "8000000000008080", "0000000080000001", "8000000080008008",
].map((hex) => [Number.parseInt(hex.slice(8), 16), Number.parseInt(hex.slice(0, 8), 16)]);

/** How far each lane turns (rho), by lane index x + 5y. */
const ROTATIONS = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];

/** Both SHA3-256 and SHAKE256 take 136 bytes a block. */
const RATE = 136;

/**
 * Keccak-f[1600], in place. Lane i is `state[2i]` (low) and `state[2i + 1]` (high).
 * Every index is in range; `?? 0` only satisfies the type checker.
 * @param {Uint32Array} state
 */
function permute(state) {
  const a = state;
  const c = new Uint32Array(10);
  const b = new Uint32Array(50);
  for (const [roundLow = 0, roundHigh = 0] of ROUND_CONSTANTS) {
    // Theta: each column's parity, folded into its neighbours.
    for (let x = 0; x < 5; x += 1) {
      c[2 * x] = (a[2 * x] ?? 0) ^ (a[2 * x + 10] ?? 0) ^ (a[2 * x + 20] ?? 0) ^ (a[2 * x + 30] ?? 0) ^ (a[2 * x + 40] ?? 0);
      c[2 * x + 1] = (a[2 * x + 1] ?? 0) ^ (a[2 * x + 11] ?? 0) ^ (a[2 * x + 21] ?? 0) ^ (a[2 * x + 31] ?? 0) ^ (a[2 * x + 41] ?? 0);
    }
    for (let x = 0; x < 5; x += 1) {
      const left = (x + 4) % 5;
      const right = (x + 1) % 5;
      const rightLow = c[2 * right] ?? 0;
      const rightHigh = c[2 * right + 1] ?? 0;
      const dLow = (c[2 * left] ?? 0) ^ ((rightLow << 1) | (rightHigh >>> 31));
      const dHigh = (c[2 * left + 1] ?? 0) ^ ((rightHigh << 1) | (rightLow >>> 31));
      for (let y = 0; y < 25; y += 5) {
        a[2 * (x + y)] = (a[2 * (x + y)] ?? 0) ^ dLow;
        a[2 * (x + y) + 1] = (a[2 * (x + y) + 1] ?? 0) ^ dHigh;
      }
    }
    // Rho and pi: each lane turned, and moved to (y, 2x + 3y).
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const from = x + 5 * y;
        const to = y + 5 * ((2 * x + 3 * y) % 5);
        const low = a[2 * from] ?? 0;
        const high = a[2 * from + 1] ?? 0;
        const turn = ROTATIONS[from] ?? 0;
        if (turn === 0) {
          b[2 * to] = low;
          b[2 * to + 1] = high;
        } else if (turn < 32) {
          b[2 * to] = (low << turn) | (high >>> (32 - turn));
          b[2 * to + 1] = (high << turn) | (low >>> (32 - turn));
        } else if (turn === 32) {
          b[2 * to] = high;
          b[2 * to + 1] = low;
        } else {
          const rest = turn - 32;
          b[2 * to] = (high << rest) | (low >>> (32 - rest));
          b[2 * to + 1] = (low << rest) | (high >>> (32 - rest));
        }
      }
    }
    // Chi: each lane mixed with the next two in its row.
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x += 1) {
        const lane = x + y;
        const next = ((x + 1) % 5) + y;
        const after = ((x + 2) % 5) + y;
        a[2 * lane] = (b[2 * lane] ?? 0) ^ (~(b[2 * next] ?? 0) & (b[2 * after] ?? 0));
        a[2 * lane + 1] = (b[2 * lane + 1] ?? 0) ^ (~(b[2 * next + 1] ?? 0) & (b[2 * after + 1] ?? 0));
      }
    }
    // Iota.
    a[0] = (a[0] ?? 0) ^ roundLow;
    a[1] = (a[1] ?? 0) ^ roundHigh;
  }
}

/**
 * The sponge: absorbs `message` with the domain bits, and squeezes `length` bytes.
 * @param {Uint8Array} message
 * @param {number} domain 0x06 for SHA-3, 0x1f for SHAKE
 * @param {number} length
 */
function sponge(message, domain, length) {
  const state = new Uint32Array(50);
  /** @param {number} index @param {number} byte */
  const xorByte = (index, byte) => {
    state[index >>> 2] = (state[index >>> 2] ?? 0) ^ (byte << ((index & 3) * 8));
  };
  let offset = 0;
  for (; offset + RATE <= message.length; offset += RATE) {
    for (let index = 0; index < RATE; index += 1) xorByte(index, message[offset + index] ?? 0);
    permute(state);
  }
  const rest = message.length - offset;
  for (let index = 0; index < rest; index += 1) xorByte(index, message[offset + index] ?? 0);
  xorByte(rest, domain);
  xorByte(RATE - 1, 0x80);
  permute(state);
  const out = new Uint8Array(length);
  for (let written = 0; ; ) {
    for (let index = 0; index < RATE && written < length; index += 1, written += 1) {
      out[written] = ((state[index >>> 2] ?? 0) >>> ((index & 3) * 8)) & 0xff;
    }
    if (written >= length) break;
    permute(state);
  }
  state.fill(0);
  return out;
}

/** SHA3-256. @param {Uint8Array} message @returns {Uint8Array<ArrayBuffer>} */
export function sha3_256(message) {
  return /** @type {Uint8Array<ArrayBuffer>} */ (sponge(message, 0x06, 32));
}

/** SHAKE256, `length` bytes of output. @param {Uint8Array} message @param {number} length @returns {Uint8Array<ArrayBuffer>} */
export function shake256(message, length) {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error("SHAKE256 needs an output length");
  return /** @type {Uint8Array<ArrayBuffer>} */ (sponge(message, 0x1f, length));
}
