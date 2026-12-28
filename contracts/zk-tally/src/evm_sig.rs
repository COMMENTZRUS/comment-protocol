//! Zero-dependency Ethereum Keccak-256 and strict EIP-191 / EIP-2 secp256k1 `ecrecover`
//! for verifying dual-signed Solana <-> EVM payout address bindings inside the RISC Zero
//! zkVM guest and native tally verifier.
//!
//! Security properties:
//! - Exact Ethereum Keccak-256 (`0x01` domain separator, NOT NIST SHA3 `0x06`)
//! - Strict EIP-191 personal_sign prefix: `"\x19Ethereum Signed Message:\n" || decimal_len || message`
//! - Strict EIP-2 low-S enforcement (`1 <= s <= SECP256K1_N / 2`) blocking signature malleability
//! - Rejects `r == 0`, `r >= n`, `v` outside `{0, 1, 27, 28}`, non-canonical hex, off-curve `x`,
//!   and point-at-infinity recovery.

/// Exact Ethereum Keccak-256 digest (rate = 136 bytes, capacity = 64 bytes, pad byte = 0x01).
pub fn keccak256(input: &[u8]) -> [u8; 32] {
    const RATE: usize = 136;
    let mut state = [0u64; 25];

    let mut offset = 0;
    while offset + RATE <= input.len() {
        for i in 0..17 {
            let off = offset + i * 8;
            let lane = u64::from_le_bytes([
                input[off],
                input[off + 1],
                input[off + 2],
                input[off + 3],
                input[off + 4],
                input[off + 5],
                input[off + 6],
                input[off + 7],
            ]);
            state[i] ^= lane;
        }
        keccak_f1600(&mut state);
        offset += RATE;
    }

    let mut block = [0u8; RATE];
    let rem = input.len() - offset;
    block[..rem].copy_from_slice(&input[offset..]);
    block[rem] ^= 0x01;
    block[RATE - 1] ^= 0x80;

    for i in 0..17 {
        let off = i * 8;
        let lane = u64::from_le_bytes([
            block[off],
            block[off + 1],
            block[off + 2],
            block[off + 3],
            block[off + 4],
            block[off + 5],
            block[off + 6],
            block[off + 7],
        ]);
        state[i] ^= lane;
    }
    keccak_f1600(&mut state);

    let mut out = [0u8; 32];
    for i in 0..4 {
        out[i * 8..(i + 1) * 8].copy_from_slice(&state[i].to_le_bytes());
    }
    out
}

fn keccak_f1600(state: &mut [u64; 25]) {
    const RC: [u64; 24] = [
        0x0000_0000_0000_0001,
        0x0000_0000_0000_8082,
        0x8000_0000_0000_808A,
        0x8000_0000_8000_8000,
        0x0000_0000_0000_808B,
        0x0000_0000_8000_0001,
        0x8000_0000_8000_8081,
        0x8000_0000_0000_8009,
        0x0000_0000_0000_008A,
        0x0000_0000_0000_0088,
        0x0000_0000_8000_8009,
        0x0000_0000_8000_000A,
        0x0000_0000_8000_808B,
        0x8000_0000_0000_008B,
        0x8000_0000_0000_8089,
        0x8000_0000_0000_8003,
        0x8000_0000_0000_8002,
        0x8000_0000_0000_0080,
        0x0000_0000_0000_800A,
        0x8000_0000_8000_000A,
        0x8000_0000_8000_8081,
        0x8000_0000_0000_8080,
        0x0000_0000_8000_0001,
        0x8000_0000_8000_8008,
    ];
    const RHO: [u32; 24] = [
        1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
    ];
    const PI: [usize; 24] = [
        10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
    ];

    for &rc in &RC {
        // Theta
        let mut c = [0u64; 5];
        for x in 0..5 {
            c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
        }
        for x in 0..5 {
            let d = c[(x + 4) % 5] ^ c[(x + 1) % 5].rotate_left(1);
            for y in 0..5 {
                state[x + 5 * y] ^= d;
            }
        }

        // Rho & Pi
        let mut current = state[1];
        for i in 0..24 {
            let target = PI[i];
            let next = state[target];
            state[target] = current.rotate_left(RHO[i]);
            current = next;
        }

        // Chi
        for y in 0..5 {
            let row = [
                state[5 * y],
                state[5 * y + 1],
                state[5 * y + 2],
                state[5 * y + 3],
                state[5 * y + 4],
            ];
            for x in 0..5 {
                state[5 * y + x] = row[x] ^ ((!row[(x + 1) % 5]) & row[(x + 2) % 5]);
            }
        }

        // Iota
        state[0] ^= rc;
    }
}

/// Computes the EIP-191 `personal_sign` digest:
/// `keccak256("\x19Ethereum Signed Message:\n" || message.len().to_string() || message)`.
pub fn eip191_hash_message(message: &[u8]) -> [u8; 32] {
    let prefix = format!("\x19Ethereum Signed Message:\n{}", message.len());
    let mut preimage = Vec::with_capacity(prefix.len() + message.len());
    preimage.extend_from_slice(prefix.as_bytes());
    preimage.extend_from_slice(message);
    keccak256(&preimage)
}

/// Unsigned 256-bit integer stored as 4 little-endian `u64` limbs.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct U256([u64; 4]);

const ZERO: U256 = U256([0, 0, 0, 0]);
const ONE: U256 = U256([1, 0, 0, 0]);

/// secp256k1 base field prime `p = 2^256 - 2^32 - 977`.
const SECP_P: U256 = U256([
    0xFFFF_FFFE_FFFF_FC2F,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
]);

/// `(p + 1) / 4` for computing square roots modulo `p` (since `p == 3 (mod 4)`).
const SECP_P_PLUS_1_DIV_4: U256 = U256([
    0xFFFF_FFFF_BFFF_FF0C,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
    0x3FFF_FFFF_FFFF_FFFF,
]);

/// `p - 2` for Fermat modular inversion modulo `p`.
const SECP_P_MINUS_2: U256 = U256([
    0xFFFF_FFFE_FFFF_FC2D,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
    0xFFFF_FFFF_FFFF_FFFF,
]);

/// secp256k1 group order `n`.
const SECP_N: U256 = U256([
    0xBFD2_5E8C_D036_4141,
    0xBAAE_DCE6_AF48_A03B,
    0xFFFF_FFFF_FFFF_FFFE,
    0xFFFF_FFFF_FFFF_FFFF,
]);

/// `n / 2` (EIP-2 canonical low-S upper bound).
const SECP_N_HALF: U256 = U256([
    0xDFE9_2F46_681B_20A0,
    0x5D57_6E73_57A4_501D,
    0xFFFF_FFFF_FFFF_FFFF,
    0x7FFF_FFFF_FFFF_FFFF,
]);

/// `n - 2` for Fermat modular inversion modulo `n`.
const SECP_N_MINUS_2: U256 = U256([
    0xBFD2_5E8C_D036_413F,
    0xBAAE_DCE6_AF48_A03B,
    0xFFFF_FFFF_FFFF_FFFE,
    0xFFFF_FFFF_FFFF_FFFF,
]);

/// `2^256 - n` used for fast modular reduction mod `n`.
const TWO256_MINUS_N: U256 = U256([
    0x402D_A173_2FC9_BEBF,
    0x4551_2319_50B7_5FC4,
    0x0000_0000_0000_0001,
    0x0000_0000_0000_0000,
]);

/// secp256k1 generator point `G = (G_X, G_Y)`.
const GEN_X: U256 = U256([
    0x59F2_815B_16F8_1798,
    0x029B_FCDB_2DCE_28D9,
    0x55A0_6295_CE87_0B07,
    0x79BE_667E_F9DC_BBAC,
]);
const GEN_Y: U256 = U256([
    0x9C47_D08F_FB10_D4B8,
    0xFD17_B448_A685_5419,
    0x5DA4_FBFC_0E11_08A8,
    0x483A_DA77_26A3_C465,
]);

impl U256 {
    fn from_be_bytes(b: &[u8; 32]) -> Self {
        let l3 = u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
        let l2 = u64::from_be_bytes([b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]]);
        let l1 = u64::from_be_bytes([b[16], b[17], b[18], b[19], b[20], b[21], b[22], b[23]]);
        let l0 = u64::from_be_bytes([b[24], b[25], b[26], b[27], b[28], b[29], b[30], b[31]]);
        U256([l0, l1, l2, l3])
    }

    fn to_be_bytes(self) -> [u8; 32] {
        let mut out = [0u8; 32];
        out[0..8].copy_from_slice(&self.0[3].to_be_bytes());
        out[8..16].copy_from_slice(&self.0[2].to_be_bytes());
        out[16..24].copy_from_slice(&self.0[1].to_be_bytes());
        out[24..32].copy_from_slice(&self.0[0].to_be_bytes());
        out
    }

    fn is_zero(self) -> bool {
        (self.0[0] | self.0[1] | self.0[2] | self.0[3]) == 0
    }

    fn cmp_val(self, other: Self) -> core::cmp::Ordering {
        for i in (0..4).rev() {
            if self.0[i] != other.0[i] {
                return self.0[i].cmp(&other.0[i]);
            }
        }
        core::cmp::Ordering::Equal
    }

    fn ge(self, other: Self) -> bool {
        self.cmp_val(other) != core::cmp::Ordering::Less
    }

    fn gt(self, other: Self) -> bool {
        self.cmp_val(other) == core::cmp::Ordering::Greater
    }

    fn bit(self, idx: usize) -> bool {
        let limb = idx / 64;
        let bit = idx % 64;
        ((self.0[limb] >> bit) & 1) == 1
    }

    fn add_carry(self, other: Self) -> (Self, bool) {
        let mut out = [0u64; 4];
        let mut carry = 0u128;
        for i in 0..4 {
            let sum = (self.0[i] as u128) + (other.0[i] as u128) + carry;
            out[i] = sum as u64;
            carry = sum >> 64;
        }
        (U256(out), carry != 0)
    }

    fn sub_borrow(self, other: Self) -> (Self, bool) {
        let mut out = [0u64; 4];
        let mut borrow = 0u128;
        for i in 0..4 {
            let a = self.0[i] as u128;
            let b = (other.0[i] as u128) + borrow;
            if a >= b {
                out[i] = (a - b) as u64;
                borrow = 0;
            } else {
                out[i] = ((1u128 << 64) + a - b) as u64;
                borrow = 1;
            }
        }
        (U256(out), borrow != 0)
    }

    fn mul_wide(self, other: Self) -> [u64; 8] {
        let mut res = [0u64; 8];
        for i in 0..4 {
            let mut carry = 0u128;
            for j in 0..4 {
                let prod = (self.0[i] as u128) * (other.0[j] as u128)
                    + (res[i + j] as u128)
                    + carry;
                res[i + j] = prod as u64;
                carry = prod >> 64;
            }
            res[i + 4] = carry as u64;
        }
        res
    }
}

// --- Field arithmetic modulo SECP_P = 2^256 - 2^32 - 977 ---

fn fp_add(a: U256, b: U256) -> U256 {
    let (sum, carry) = a.add_carry(b);
    if carry || sum.ge(SECP_P) {
        sum.sub_borrow(SECP_P).0
    } else {
        sum
    }
}

fn fp_sub(a: U256, b: U256) -> U256 {
    let (diff, borrow) = a.sub_borrow(b);
    if borrow {
        diff.add_carry(SECP_P).0
    } else {
        diff
    }
}

fn fp_neg(a: U256) -> U256 {
    if a.is_zero() {
        ZERO
    } else {
        SECP_P.sub_borrow(a).0
    }
}

/// Reduces a 512-bit product modulo `p = 2^256 - 0x1000003D1`.
fn fp_reduce_wide(t: [u64; 8]) -> U256 {
    const C: u128 = 0x1_0000_03D1; // 2^32 + 977

    // Fold upper 256 bits: low + high * C
    let mut acc = [0u64; 5];
    let mut carry = 0u128;
    for i in 0..4 {
        let v = (t[i] as u128) + (t[i + 4] as u128) * C + carry;
        acc[i] = v as u64;
        carry = v >> 64;
    }
    acc[4] = carry as u64;

    // Fold acc[4] * C into low 256 bits
    let mut out = [0u64; 4];
    let mut carry2 = (acc[4] as u128) * C;
    for i in 0..4 {
        let v = (acc[i] as u128) + (carry2 & 0xFFFF_FFFF_FFFF_FFFF);
        out[i] = v as u64;
        carry2 = (carry2 >> 64) + (v >> 64);
    }

    let mut r = U256(out);
    if carry2 != 0 {
        let extra = U256([(carry2 * C) as u64, ((carry2 * C) >> 64) as u64, 0, 0]);
        let (sum, c3) = r.add_carry(extra);
        r = if c3 || sum.ge(SECP_P) {
            sum.sub_borrow(SECP_P).0
        } else {
            sum
        };
    }
    while r.ge(SECP_P) {
        r = r.sub_borrow(SECP_P).0;
    }
    r
}

fn fp_mul(a: U256, b: U256) -> U256 {
    fp_reduce_wide(a.mul_wide(b))
}

fn fp_sq(a: U256) -> U256 {
    fp_mul(a, a)
}

fn fp_pow(mut base: U256, exp: U256) -> U256 {
    let mut acc = ONE;
    for i in 0..256 {
        if exp.bit(i) {
            acc = fp_mul(acc, base);
        }
        base = fp_sq(base);
    }
    acc
}

fn fp_inv(a: U256) -> U256 {
    fp_pow(a, SECP_P_MINUS_2)
}

fn fp_sqrt(a: U256) -> Option<U256> {
    let y = fp_pow(a, SECP_P_PLUS_1_DIV_4);
    if fp_sq(y) == a {
        Some(y)
    } else {
        None
    }
}

// --- Scalar arithmetic modulo SECP_N ---

fn fn_reduce_u256(a: U256) -> U256 {
    if a.ge(SECP_N) {
        a.sub_borrow(SECP_N).0
    } else {
        a
    }
}

#[cfg(test)]
fn fn_add(a: U256, b: U256) -> U256 {
    let (sum, carry) = a.add_carry(b);
    if carry || sum.ge(SECP_N) {
        sum.sub_borrow(SECP_N).0
    } else {
        sum
    }
}

fn fn_neg(a: U256) -> U256 {
    let r = fn_reduce_u256(a);
    if r.is_zero() {
        ZERO
    } else {
        SECP_N.sub_borrow(r).0
    }
}

/// Reduces a 512-bit integer modulo `n` via shift-and-subtract (simple, exact, branch-light).
fn fn_reduce_wide(t: [u64; 8]) -> U256 {
    // Fold high 256 bits using 2^256 == TWO256_MINUS_N (mod n) twice, then final subtraction.
    let mut cur = [0u64; 8];
    cur.copy_from_slice(&t);

    // Since TWO256_MINUS_N < 2^129, each fold shrinks bit-width by >= 127 bits; 3 folds suffice.
    for _ in 0..3 {
        let hi = U256([cur[4], cur[5], cur[6], cur[7]]);
        if hi.is_zero() {
            break;
        }
        let prod = hi.mul_wide(TWO256_MINUS_N);
        let mut next = [0u64; 8];
        let mut carry = 0u128;
        for i in 0..4 {
            let v = (cur[i] as u128) + (prod[i] as u128) + carry;
            next[i] = v as u64;
            carry = v >> 64;
        }
        for i in 4..8 {
            let v = (prod[i] as u128) + carry;
            next[i] = v as u64;
            carry = v >> 64;
        }
        cur = next;
    }

    let mut r = U256([cur[0], cur[1], cur[2], cur[3]]);
    while r.ge(SECP_N) {
        r = r.sub_borrow(SECP_N).0;
    }
    r
}

fn fn_mul(a: U256, b: U256) -> U256 {
    fn_reduce_wide(a.mul_wide(b))
}

fn fn_pow(mut base: U256, exp: U256) -> U256 {
    let mut acc = ONE;
    for i in 0..256 {
        if exp.bit(i) {
            acc = fn_mul(acc, base);
        }
        base = fn_mul(base, base);
    }
    acc
}

fn fn_inv(a: U256) -> U256 {
    fn_pow(a, SECP_N_MINUS_2)
}

// --- secp256k1 Jacobian curve arithmetic (a = 0, b = 7) ---

#[derive(Clone, Copy)]
struct JacobianPoint {
    x: U256,
    y: U256,
    z: U256,
    infinity: bool,
}

impl JacobianPoint {
    const INFINITY: Self = Self {
        x: ZERO,
        y: ZERO,
        z: ZERO,
        infinity: true,
    };

    fn from_affine(x: U256, y: U256) -> Self {
        Self {
            x,
            y,
            z: ONE,
            infinity: false,
        }
    }

    fn double(self) -> Self {
        if self.infinity || self.y.is_zero() {
            return Self::INFINITY;
        }
        // Standard a=0 Jacobian doubling:
        // A = X^2, B = Y^2, C = B^2
        // D = 2*((X + B)^2 - A - C), E = 3*A, F = E^2
        // X3 = F - 2*D, Y3 = E*(D - X3) - 8*C, Z3 = 2*Y*Z
        let a = fp_sq(self.x);
        let b = fp_sq(self.y);
        let c = fp_sq(b);
        let x_plus_b = fp_add(self.x, b);
        let t1 = fp_sub(fp_sub(fp_sq(x_plus_b), a), c);
        let d = fp_add(t1, t1);
        let e = fp_add(fp_add(a, a), a);
        let f = fp_sq(e);
        let two_d = fp_add(d, d);
        let x3 = fp_sub(f, two_d);
        let c2 = fp_add(c, c);
        let c4 = fp_add(c2, c2);
        let c8 = fp_add(c4, c4);
        let y3 = fp_sub(fp_mul(e, fp_sub(d, x3)), c8);
        let yz = fp_mul(self.y, self.z);
        let z3 = fp_add(yz, yz);
        Self {
            x: x3,
            y: y3,
            z: z3,
            infinity: false,
        }
    }

    fn add(self, other: Self) -> Self {
        if self.infinity {
            return other;
        }
        if other.infinity {
            return self;
        }
        let z1z1 = fp_sq(self.z);
        let z2z2 = fp_sq(other.z);
        let u1 = fp_mul(self.x, z2z2);
        let u2 = fp_mul(other.x, z1z1);
        let s1 = fp_mul(self.y, fp_mul(other.z, z2z2));
        let s2 = fp_mul(other.y, fp_mul(self.z, z1z1));

        if u1 == u2 {
            if s1 == s2 {
                return self.double();
            }
            return Self::INFINITY;
        }

        let h = fp_sub(u2, u1);
        let i = fp_sq(fp_add(h, h));
        let j = fp_mul(h, i);
        let r_diff = fp_sub(s2, s1);
        let r = fp_add(r_diff, r_diff);
        let v = fp_mul(u1, i);
        let x3 = fp_sub(fp_sub(fp_sq(r), j), fp_add(v, v));
        let s1j = fp_mul(s1, j);
        let y3 = fp_sub(fp_mul(r, fp_sub(v, x3)), fp_add(s1j, s1j));
        let z1_plus_z2 = fp_add(self.z, other.z);
        let z3 = fp_mul(fp_sub(fp_sub(fp_sq(z1_plus_z2), z1z1), z2z2), h);
        Self {
            x: x3,
            y: y3,
            z: z3,
            infinity: false,
        }
    }

    fn scalar_mul(self, scalar: U256) -> Self {
        let mut acc = Self::INFINITY;
        let mut addend = self;
        for i in 0..256 {
            if scalar.bit(i) {
                acc = acc.add(addend);
            }
            addend = addend.double();
        }
        acc
    }

    fn to_affine(self) -> Option<(U256, U256)> {
        if self.infinity || self.z.is_zero() {
            return None;
        }
        let z_inv = fp_inv(self.z);
        let z_inv2 = fp_sq(z_inv);
        let z_inv3 = fp_mul(z_inv2, z_inv);
        Some((fp_mul(self.x, z_inv2), fp_mul(self.y, z_inv3)))
    }
}

fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_evm_sig_65(sig_hex: &str) -> Option<[u8; 65]> {
    let raw = sig_hex.strip_prefix("0x").or_else(|| sig_hex.strip_prefix("0X")).unwrap_or(sig_hex);
    if raw.len() != 130 {
        return None;
    }
    let bytes = raw.as_bytes();
    let mut out = [0u8; 65];
    for i in 0..65 {
        let hi = decode_hex_nibble(bytes[i * 2])?;
        let lo = decode_hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

/// Recovers the 20-byte Ethereum address from a 32-byte digest and a 65-byte ECDSA signature
/// (`r[0..32] || s[32..64] || v[64]`), enforcing strict EIP-2 low-S (`1 <= s <= n/2`).
pub fn ecrecover_address(digest: &[u8; 32], sig_bytes: &[u8; 65]) -> Option<[u8; 20]> {
    let mut r_bytes = [0u8; 32];
    let mut s_bytes = [0u8; 32];
    r_bytes.copy_from_slice(&sig_bytes[0..32]);
    s_bytes.copy_from_slice(&sig_bytes[32..64]);
    let v = sig_bytes[64];

    let recid = match v {
        0 | 27 => 0u8,
        1 | 28 => 1u8,
        _ => return None,
    };

    let r = U256::from_be_bytes(&r_bytes);
    let s = U256::from_be_bytes(&s_bytes);

    // Strict range checks + EIP-2 low-S enforcement
    if r.is_zero() || r.ge(SECP_N) || s.is_zero() || s.gt(SECP_N_HALF) {
        return None;
    }

    // Recover curve point R = (r, y) where y^2 = r^3 + 7 (mod p)
    let x = r; // r < n < p
    let rhs = fp_add(fp_mul(fp_sq(x), x), U256([7, 0, 0, 0]));
    let mut y = fp_sqrt(rhs)?;
    if ((y.0[0] & 1) as u8) != recid {
        y = fp_neg(y);
    }
    let r_pt = JacobianPoint::from_affine(x, y);

    let z = fn_reduce_u256(U256::from_be_bytes(digest));
    let r_inv = fn_inv(r);
    let u1 = fn_mul(fn_neg(z), r_inv);
    let u2 = fn_mul(s, r_inv);

    let g_pt = JacobianPoint::from_affine(GEN_X, GEN_Y);
    let q_pt = g_pt.scalar_mul(u1).add(r_pt.scalar_mul(u2));
    let (qx, qy) = q_pt.to_affine()?;

    let mut pub_uncompressed = [0u8; 64];
    pub_uncompressed[0..32].copy_from_slice(&qx.to_be_bytes());
    pub_uncompressed[32..64].copy_from_slice(&qy.to_be_bytes());
    let pub_hash = keccak256(&pub_uncompressed);
    let mut addr = [0u8; 20];
    addr.copy_from_slice(&pub_hash[12..32]);
    Some(addr)
}

/// Verifies an Ethereum EIP-191 `personal_sign` signature (65-byte hex, optional `0x` prefix)
/// over `message` against `expected_address`, enforcing strict EIP-2 low-S.
pub fn verify_eip191_signature(
    message: &[u8],
    sig_hex: &str,
    expected_address: &[u8; 20],
) -> bool {
    if *expected_address == [0u8; 20] {
        return false;
    }
    let Some(sig_bytes) = decode_evm_sig_65(sig_hex) else {
        return false;
    };
    let digest = eip191_hash_message(message);
    match ecrecover_address(&digest, &sig_bytes) {
        Some(recovered) => {
            let mut diff = 0u8;
            for i in 0..20 {
                diff |= recovered[i] ^ expected_address[i];
            }
            diff == 0
        }
        None => false,
    }
}

#[cfg(test)]
pub(crate) fn test_evm_address_from_privkey(privkey: &[u8; 32]) -> [u8; 20] {
    let d = fn_reduce_u256(U256::from_be_bytes(privkey));
    assert!(!d.is_zero(), "zero private key");
    let g = JacobianPoint::from_affine(GEN_X, GEN_Y);
    let (qx, qy) = g.scalar_mul(d).to_affine().expect("valid pubkey");
    let mut pub_uncompressed = [0u8; 64];
    pub_uncompressed[0..32].copy_from_slice(&qx.to_be_bytes());
    pub_uncompressed[32..64].copy_from_slice(&qy.to_be_bytes());
    let hash = keccak256(&pub_uncompressed);
    let mut addr = [0u8; 20];
    addr.copy_from_slice(&hash[12..32]);
    addr
}

#[cfg(test)]
pub(crate) fn test_sign_eip191(privkey: &[u8; 32], message: &[u8]) -> String {
    use sha2::{Digest, Sha256};

    let d = fn_reduce_u256(U256::from_be_bytes(privkey));
    let digest = eip191_hash_message(message);
    let z = fn_reduce_u256(U256::from_be_bytes(&digest));

    // Deterministic test nonce k derived from SHA-256(privkey || digest)
    let mut h = Sha256::new();
    h.update(privkey);
    h.update(digest);
    let k_raw: [u8; 32] = h.finalize().into();
    let k = fn_reduce_u256(U256::from_be_bytes(&k_raw));
    assert!(!k.is_zero());

    let g = JacobianPoint::from_affine(GEN_X, GEN_Y);
    let (rx, ry) = g.scalar_mul(k).to_affine().expect("valid R");
    let r = fn_reduce_u256(rx);
    assert!(!r.is_zero());

    let k_inv = fn_inv(k);
    let mut s = fn_mul(k_inv, fn_add(z, fn_mul(r, d)));
    let mut recid = (ry.0[0] & 1) as u8;
    // Normalize to strict EIP-2 low-S
    if s.gt(SECP_N_HALF) {
        s = fn_neg(s);
        recid ^= 1;
    }

    let mut out = String::with_capacity(132);
    out.push_str("0x");
    for b in r.to_be_bytes() {
        out.push_str(&format!("{:02x}", b));
    }
    for b in s.to_be_bytes() {
        out.push_str(&format!("{:02x}", b));
    }
    out.push_str(&format!("{:02x}", 27u8 + recid));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_to_arr<const N: usize>(s: &str) -> [u8; N] {
        let raw = s.strip_prefix("0x").unwrap_or(s);
        assert_eq!(raw.len(), N * 2);
        let mut out = [0u8; N];
        for i in 0..N {
            out[i] = u8::from_str_radix(&raw[i * 2..i * 2 + 2], 16).unwrap();
        }
        out
    }

    #[test]
    fn keccak256_matches_official_ethereum_vectors() {
        assert_eq!(
            keccak256(b""),
            hex_to_arr::<32>("0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470")
        );
        assert_eq!(
            keccak256(b"abc"),
            hex_to_arr::<32>("0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45")
        );
    }

    #[test]
    fn eip191_ecrecover_matches_ethers_v6_signatures_and_rejects_high_s_malleability() {
        // Independent ethers v6 Wallet 1 vector (v = 0x1c = 28)
        let w1_priv =
            hex_to_arr::<32>("0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
        let w1_addr = hex_to_arr::<20>("0xfcad0b19bb29d4674531d6f115237e16afce377c");
        assert_eq!(test_evm_address_from_privkey(&w1_priv), w1_addr);

        let m1 = b"COMMENT_PROTOCOL_EVM_LINK_V1\n11111111111111111111111111111111\n0xfcad0b19bb29d4674531d6f115237e16afce377c\n2026-12-14T08:00:00.000Z\nevmnonce1";
        assert_eq!(
            eip191_hash_message(m1),
            hex_to_arr::<32>("0x8dacab93e3ed645304215b725e526339df03b96ce1d5194d199c57d54e12cb92")
        );
        let w1_sig = "0xb480b80f0ffc3cd8320abae5c33ad04ad39024cf357d860dba2b57910ba9d65a40586b73bf4639dc729bc69a8e43315393d6bf4943e99d4f83b8daf083add1ef1c";
        assert!(verify_eip191_signature(m1, w1_sig, &w1_addr));

        // Wrong expected address MUST fail
        let wrong_addr = hex_to_arr::<20>("0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a");
        assert!(!verify_eip191_signature(m1, w1_sig, &wrong_addr));

        // Tampered message MUST fail
        assert!(!verify_eip191_signature(b"tampered", w1_sig, &w1_addr));

        // Independent ethers v6 Wallet 2 vector (v = 0x1b = 27)
        let w2_priv =
            hex_to_arr::<32>("0x1111111111111111111111111111111111111111111111111111111111111111");
        assert_eq!(test_evm_address_from_privkey(&w2_priv), wrong_addr);
        let w2_sig = "0x533ed47469a52722434e67305b3f73018b5f553339876cf9c7287835677c07bb7a6f04090b33e38ed3ecb6f5ad51c118171157378945bcae2fff1215057bb25f1b";
        assert!(verify_eip191_signature(b"hello ethereum", w2_sig, &wrong_addr));

        // EIP-2 high-S malleable twin `(r, n - s, v ^ 1)` MUST be rejected!
        let mut sig_bytes = decode_evm_sig_65(w1_sig).unwrap();
        let mut s_arr = [0u8; 32];
        s_arr.copy_from_slice(&sig_bytes[32..64]);
        let high_s = fn_neg(U256::from_be_bytes(&s_arr));
        sig_bytes[32..64].copy_from_slice(&high_s.to_be_bytes());
        sig_bytes[64] = if sig_bytes[64] == 27 { 28 } else { 27 };
        let mut malleable_hex = String::from("0x");
        for b in sig_bytes {
            malleable_hex.push_str(&format!("{:02x}", b));
        }
        assert!(!verify_eip191_signature(m1, &malleable_hex, &w1_addr));

        // Round-trip test_sign_eip191
        let self_sig = test_sign_eip191(&w1_priv, m1);
        assert!(verify_eip191_signature(m1, &self_sig, &w1_addr));
    }
}
