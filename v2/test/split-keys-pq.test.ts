/**
 * Split keys' post-quantum crypto (plan step 8j): SHA-3 (`vault/src/keccak.js`),
 * X-Wing (`vault/src/xwing.js`) inside HPKE (`vault/src/hpke.js`), and the
 * ML-DSA-44 that signs root-made tags (`vault/src/pq.js`).
 *
 * The vault runs WebCrypto's ML-KEM-768 and ML-DSA-44; the console runs
 * noble's (`console/src/lib/post-quantum.ts`). These tests check the vault's
 * against the drafts' own vectors and against noble, both ways, so a keyslot
 * or a tag made in the browser opens and checks out in the vault.
 */
import { Buffer } from "node:buffer";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import { describe, expect, it } from "vitest";
import { AEAD, decap, encap, keySchedule, openBase, publicKeyOf, sealBase } from "../vault/src/hpke.js";
import { sha3_256, shake256 } from "../vault/src/keccak.js";
import { mlDsa44, mlKem768 } from "../vault/src/pq.js";
import { readXWingKey, toBase64Url, usablePublicKey } from "../vault/src/split.js";
import { checkPublicKey, validMlKemKey } from "../vault/src/xwing.js";

const hex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const text = (value: string) => new TextEncoder().encode(value);

describe("SHA-3 (FIPS 202)", () => {
  // Values from OpenSSL: an empty input, inputs either side of one 136-byte block, and two blocks.
  it.each([
    { input: "", length: 0, digest: "a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a" },
    { input: "61", length: 135, digest: "8094bb53c44cfb1e67b7c30447f9a1c33696d2463ecc1d9c92538913392843c9" },
    { input: "61", length: 136, digest: "3fc5559f14db8e453a0a3091edbd2bc25e11528d81c66fa570a4efdcc2695ee1" },
    { input: "a3", length: 200, digest: "79f38adec5c20307a98ef76e8324afbfd46cfd81b22e3973c65fa1bd9de31787" },
  ])("SHA3-256 of $length bytes of $input", ({ input, length, digest }) => {
    expect(toHex(sha3_256(new Uint8Array(length).fill(input === "" ? 0 : Number.parseInt(input, 16))))).toBe(digest);
  });

  it.each([
    { input: "", length: 0, out: 32, digest: "46b9dd2b0ba88d13233b3feb743eeb243fcd52ea62b81b82b50c27646ed5762f" },
    {
      input: "a3",
      length: 200,
      out: 96,
      digest: "cd8a920ed141aa0407a22d59288652e9d9f1a7ee0c1e7c1ca699424da84a904d2d700caae7396ece96604440577da4f3aa22aeb8857f961c4cd8e06f0ae6610b1048a7f64e1074cd629e85ad7566048efc4fb500b486a3309a8f26724c0ed628",
    },
  ])("SHAKE256 of $length bytes of $input, $out bytes out", ({ input, length, out, digest }) => {
    expect(toHex(shake256(new Uint8Array(length).fill(input === "" ? 0 : Number.parseInt(input, 16)), out))).toBe(digest);
  });

  it("squeezes more than one block", () => {
    expect(toHex(shake256(new Uint8Array(136).fill(0x61), 300))).toBe(
      [
        "8fcc5a08f0a1f6827c9cf64ee8d16e0443106359ca6c8efd230759256f44996a703c7fa566b8308f7050f4c717418c5ef75f512d1ba01f4f1ff5984e1bc89efd",
        "19158476dbf0a60f1b4a420ec9cddf767a417dbaa363b368a74da06d8489991c2b74d30ed9b6be659d3964a3b358b20c938116560d0e077919338eb725a7a469",
        "e2cf0e95801194308ba9d43ae41d2e4e7c1cb4992dfb8c3a32124270bf6fcea9c20d6cce34d2d2bda2359d05f408c51816aeea0b509232b37585052b1192f91e",
        "8442669cb19c38a04f222531cb5f7784e0cfa0cfd03d2868b82379ef02561b5034d97dc2a2fa103dc5e65abd94cb60b12be7b7947f91210f9d2a2460356b50b0",
        "510c6d089bcd83ec04622f7e02455af94f1819b8ffab955003153b68204daa45a23735cae20fd6f006f1857f",
      ].join(""),
    );
  });
});

/** draft-ietf-hpke-pq-05, appendix A.5: MLKEM768-X25519 (X-Wing), HKDF-SHA256, ChaCha20-Poly1305. */
const VECTOR = {
    info: "34663634363532303666366532303631323034373732363536333639363136653230353537323665",
    skRm: "b6bfa0299b955e85224df2e468f29eeab377ff3b96d4462b39447a22d32b91be",
    pkRm: [
      "d3d102410970b8bab2984008669914490c95dea2c2ae331ca229aaf3609a6d5acbd60a9ecdd71cd462c08300c474e318b554675679b6d4e1bb1a76269a7a87e6",
      "8335ba54593239290f35b65e5aa0d3352933339336e83260125e10ac21c97b40cff8385a18b2b7d62436377a13b00c27d22fea4176ff76ab80970ff0e26101c2",
      "45b7c33dcaa420da8ab4df41b88985c6f3845e5a5364e7d7a74ae764c175bd462017cbbc5f684a7e4494391d050b83ba9ba66347774c707658c5cfe481a8c20e",
      "fc670314d7569a4793625abfd6579435b31886f80924c88c9a4011a0c58b6fe85c5330ca27aa80ffcc58d3ac6a759897b44893bf8b520802b4d7d56bc24976ba",
      "32c070f0cc7fd88c19e958de0b8fe93a7669b5bb8cf80a88e6aa827924cb1659fe6177023611ddd30eb913ad8b2c08fc8209bb9719c61450518881ca5b12b8c7",
      "3ba3c27824773b5ec6571df41b277555d9aa8f566444614a8473d3b1a5e997af066ae1f355338302952281c82ba94f50a22e9ba55a56193d1a3f4b5365f7eb2c",
      "a81cb4573c33d1d9861cac8d4cf327c0393ab0c0b02572bbc3821bedb45d40257e1f7643796786fcf50126eb136b35737794168a15643973639f6b6f3dd945d3",
      "ac6a5ab96e5d4b8fdcc54809053828610ee3a56bf4c84447147a9ca5745d5c05e3d9cfa659bb4c4c8f2e006826c27633a120c32151deaa2a98bc9578232b5186",
      "04a5186fc7ac6a1e594b09106418eb1aa1ec6b44fabeae5105d75531b9279b07f6277ab297a5ea77d2383154bcb9db8a08fbb10522987d63c99958a774160333",
      "f5f208567a311464b59ebb8cc8375a1f02470de68bad55c8e5184c8c4a0dcd45bfb59995f4c48ecf947896126830818aca48c0749c057b6591d381922d8bb593",
      "e09d4bb7b6b046179c16a1d6b4149fb1cee31b6b9a015cca526cfac8bf060c699e751c9456c26d832d58926032bb78ffa44d0d024f7a417e1b452f1f779d49c8",
      "6e0784ab97686acb025c90f9893cc13bfc9186f0e9946ba498eb15a6684828bc0ca91482ce91dc4c12d0ce4b936e2556aebdc48cede6adcc066e78895086b493",
      "16725d9a0987ca75a7e00b0bbe909397389fead7a8ff73bf94bb4272b27b9354bdbf3777a978024d074a45077ed0435b8b845e4481139b39ad1276973fd1cd8b",
      "1cc6e27b16998a7d6295c98347998d6669b15270dba7c098f16136015bd3b1c5897b1312f230e49bc07476cf4deb5bf0c971d5ac37f980283940c4e52999c549",
      "aed09681a7f350f5a1bb1dd5a3b8837a22d506eb2029146817ec955d9dbc2939514ecf468c4eeb85198230effac612fb73348b42bcb9b27d9816a16596fb3618",
      "e71bcc321a4523a66ca248ac032c06b9e24cb084c59bc489868639ae7533f8f03a4eeb56f8a3568f687f38f83fbe163673eb76275b79d7f32a9109c30eaa96a0",
      "f622503c0337801fd9b2007603ce73c0378b250c35b634b6c8ac2cec1fbb24561a7a7812e77b4844bf9c6a299b409303c85199ca5dc6eac4e4f85ff10a464d96",
      "c71382760af67fdf006c4eb6b627861d5bf1978588c02825ac70206274742af05a0dd136c2d465ac90b4293d05381d5911dcf48a878a6cf8d971d62c14700867",
      "e91dd050f85d68c32e227e5be68d3de029608179f6f83b95e5deb6263fc01c80641763ebe08e7add5686b0ed1d1e7053982aa616130939d0a09462df7dc74d05",
    ].join(""),
    enc: [
      "ab354dd589f74ee0eab7718a630cbec5df1d09058e177cd6dd141d883450ddd70c050d88bed3d07cce23415cab411108cc30906482a71adcb134a56e978a6152",
      "a8e063b24acd1534f264f10458152a9ed4f1f32b3d480c4f2453b7fdea7720146b3ee92cf8a13a4840076f68c911c65fa3db5053fb0aabf79e64cd5e7aa71b2b",
      "9641e713ec7df552e17d5020f8721ee449b42c888e2a3f87cfd96e3a98c3e7c4cd8f647f899570f596bf17d2b6fa2cad19706d9cc3cf09493e1c7ffa0eb2a455",
      "9ae1d940fdbef97bed383e6ccfdb448d9f1a81805166b32c2af2e16878c6dc46ab43323ed9c136b925239782e3c329c31a5cf2a80faf025a80766e244605c27a",
      "fe4b624d9d8ca99b6ef5439ed1ad044b518c434385acd49f1369ded6624a2832a571ccdd70d08b3c04cb1cd3136166f9a485f536f69ec66f0293e840025ccaac",
      "42f8e5f7c9cb818076c272797047f5e50c1e9f1dab81cfb48fe4c4998b2427f009702b145f34ad8dbc3e7ad4e4023057ba31cd02c4c0545ebf71eb02533e8eaa",
      "2b2f2690ee1407bf1f66dc5f4d836c45b82f10b720df72d237488a9af1b6dfb4741fd613379c2e211e77f7fae6b3734ad81de2d452005334857c4a3cbc82afc7",
      "428fe510495969b296d24e1a7431f557d48578cf92ae86c0392f0ba73755a9e5465c8e3495e4cd2a82d463244341e39414e26c9b242f31d2cf0e46b2aeb11dd5",
      "e56ec44834350d151344229e410faff2b2ace5c9b3fa12571db1d28da2c7133492781dac41b7a7e2bac2260fd12f56939033587824c9dfb17d41b3bceea53763",
      "193abe0c7c184d5de161ef5312f31fab42478c9a193b868e4d29b2b7624f3ebe740f393d03d843cd5327286a579fd2a6e37aca5b64f9316115d612c7781e704e",
      "a7d182701c5019975cad14fbf4ab3904d4a35acaf0be32d716a1ef5d7188fc418ae9e60744325a3e8001655b756df94c24031c3ce32bd90c0ecdac52ca140fda",
      "d7f44d04bd0a7e2a726c54cf9793f8784a23296f65da3fd1cbc18300d503c5b27be99b9b0e32d20b3614dc8a999f30c2779dd7886cfd486dc1c93ebcf517b521",
      "0a4359d9fa1805381f0f2261ff47de01de555d98bc1a30dda557a83007b61636abaf9041f96890f0f565eefc45859fbcd32d91b203215541227a4fcc3d95be2d",
      "db0702878caa20f2da62c4ff9fe33af591ba1ec241fbe2208e0480f8b1cca1679c096f8f5a02a33e9df445b3274ac112b43d51510135cd3f532a3379e90bb7f0",
      "cb43717e90555bb1a80924cc69577455687cceb9b1610c05839541e87ad83d79ef3ff24ace1934cfbe989691959d93ac48c716b672b370dd4c144ca1e3250870",
      "7a6ef8aa29b55759b3d054c56bee1baa6f41b84b9fc3fd681a1a1528eac578141529836a29dda1501a49ba2455367256d2fe6f74ebb74ef9a49a94a4c6cd1dd0",
      "9810f0e9bffa69dd8c94d226d0b2977b11a35382888961004a44c60fd602e9ff4271287e9240ba96146515b9db9da60375aeeafeac1eeb764faebacd197df278",
      "17c35fe4c5c802e43349d7bc95c8b40c001449d3251c1d92ff6d5c3b08c4b27c",
    ].join(""),
    shared_secret: "e059d39125d1f09a7232413a13ec5cb18a37417675442c962700d59da46d105a",
    key: "100a6260ae1a2660dd575fd4f8bf8ebddda22b8bdb0f1bca9fcb26c0aa12418e",
    base_nonce: "b55542ef5c7fc75d075bbfde",
};

describe("HPKE with X-Wing (draft-ietf-hpke-pq)", () => {
  it("matches the draft's vector: the public key, the shared secret and the key schedule", async () => {
    expect(toHex(await publicKeyOf(hex(VECTOR.skRm)))).toBe(VECTOR.pkRm);
    const sharedSecret = await decap(hex(VECTOR.enc), hex(VECTOR.skRm));
    expect(toHex(sharedSecret)).toBe(VECTOR.shared_secret);
    // Split keys seal with AES-256-GCM; the vector's AEAD changes only the suite id the schedule binds.
    const schedule = await keySchedule(AEAD.chacha20poly1305, sharedSecret, hex(VECTOR.info));
    expect(toHex(schedule.key)).toBe(VECTOR.key);
    expect(toHex(schedule.baseNonce)).toBe(VECTOR.base_nonce);
  });

  it("opens what it sealed, and refuses it under other additional data, other info, or another key", async () => {
    const privateKey = random(32);
    const other = random(32);
    const publicKey = await publicKeyOf(privateKey);
    const { enc, ciphertext } = await sealBase({ publicKey, info: text("info"), aad: text("aad"), plaintext: text("hello") });
    expect(enc.length).toBe(1120);
    await expect(openBase({ privateKey, enc, info: text("info"), aad: text("aad"), ciphertext })).resolves.toEqual(text("hello"));
    await expect(openBase({ privateKey, enc, info: text("info"), aad: text("aae"), ciphertext })).rejects.toThrow();
    await expect(openBase({ privateKey, enc, info: text("infp"), aad: text("aad"), ciphertext })).rejects.toThrow();
    await expect(openBase({ privateKey: other, enc, info: text("info"), aad: text("aad"), ciphertext })).rejects.toThrow();
    // Either half of the ciphertext changed: it no longer opens.
    for (const at of [0, 1100]) {
      const changed = Uint8Array.from(enc);
      changed[at] = (changed[at] ?? 0) ^ 1;
      await expect(openBase({ privateKey, enc: changed, info: text("info"), aad: text("aad"), ciphertext })).rejects.toThrow();
    }
  });
});

describe("the vault's X-Wing and noble's (the console's) agree", () => {
  it("gives the same public key for the same private key", async () => {
    for (let round = 0; round < 3; round += 1) {
      const seed = random(32);
      expect(toHex(await publicKeyOf(seed))).toBe(toHex(ml_kem768_x25519.keygen(seed).publicKey));
    }
  });

  it("opens what noble sealed, and noble opens what the vault sealed", async () => {
    const seed = random(32);
    const publicKey = await publicKeyOf(seed);
    const fromNoble = ml_kem768_x25519.encapsulate(publicKey);
    expect(toHex(await decap(fromNoble.cipherText, seed))).toBe(toHex(fromNoble.sharedSecret));
    const fromVault = await encap(publicKey);
    expect(toHex(ml_kem768_x25519.decapsulate(fromVault.enc, seed))).toBe(toHex(fromVault.sharedSecret));
  });

  it("ML-KEM-768 alone: the same key from a seed, and each opens the other's", async () => {
    const seed = random(64);
    const noble = ml_kem768.keygen(seed);
    expect(toHex(await mlKem768.publicKey(seed))).toBe(toHex(noble.publicKey));
    const sealed = await mlKem768.encapsulate(noble.publicKey);
    expect(toHex(ml_kem768.decapsulate(sealed.ciphertext, noble.secretKey))).toBe(toHex(sealed.sharedSecret));
    const fromNoble = ml_kem768.encapsulate(noble.publicKey);
    expect(toHex(await mlKem768.decapsulate(seed, fromNoble.cipherText))).toBe(toHex(fromNoble.sharedSecret));
  });

  it("ML-DSA-44: the same key from a seed, and each checks the other's signatures", async () => {
    const seed = random(32);
    const noble = ml_dsa44.keygen(seed);
    const publicKey = await mlDsa44.publicKey(seed);
    expect(toHex(publicKey)).toBe(toHex(noble.publicKey));
    const message = text("agw credential tag v2");
    const fromVault = await (await mlDsa44.signer(seed)).sign(message);
    expect(fromVault.length).toBe(2420);
    expect(ml_dsa44.verify(fromVault, message, noble.publicKey)).toBe(true);
    const fromNoble = ml_dsa44.sign(message, noble.secretKey);
    expect(await mlDsa44.verify(publicKey, fromNoble, message)).toBe(true);
    expect(await mlDsa44.verify(publicKey, fromNoble, text("agw credential tag v3"))).toBe(false);
    expect(await mlDsa44.verify(await mlDsa44.publicKey(random(32)), fromNoble, message)).toBe(false);
  });
});

describe("a public key the vault seals to", () => {
  it("is refused when its ML-KEM-768 half has a number at or above the modulus", async () => {
    const publicKey = await publicKeyOf(random(32));
    expect(validMlKemKey(publicKey.subarray(0, 1184))).toBe(true);
    const changed = Uint8Array.from(publicKey);
    // The first number is the first byte and the low half of the second: 0xfff is above 3329.
    changed[0] = 0xff;
    changed[1] = (changed[1] ?? 0) | 0x0f;
    expect(validMlKemKey(changed.subarray(0, 1184))).toBe(false);
    expect(() => checkPublicKey(changed)).toThrow();
    await expect(encap(changed)).rejects.toThrow();
    expect(() => readXWingKey(toBase64Url(changed))).toThrow();
  });

  it("is refused when its X25519 half is not written canonically, or gives an all-zero secret", async () => {
    const publicKey = await publicKeyOf(random(32));
    const topBit = Uint8Array.from(publicKey);
    topBit[1215] = (topBit[1215] ?? 0) | 0x80;
    expect(() => readXWingKey(toBase64Url(topBit))).toThrow();
    // u = 0 is written canonically, but X25519 refuses it: nothing sealed to it would hold.
    const zero = Uint8Array.from(publicKey);
    zero.fill(0, 1184);
    expect(() => readXWingKey(toBase64Url(zero))).not.toThrow();
    await expect(usablePublicKey(toBase64Url(zero))).rejects.toThrow();
    await expect(usablePublicKey(toBase64Url(publicKey))).resolves.toHaveLength(1216);
  });

  it("is refused at any other length", () => {
    expect(() => readXWingKey(toBase64Url(random(32)))).toThrow();
    expect(() => readXWingKey(toBase64Url(random(1217)))).toThrow();
  });
});
