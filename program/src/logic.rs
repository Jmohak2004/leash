//! Pure policy logic and account layouts. No syscalls here, so everything is unit-tested on
//! the host (`cargo test`). The entrypoint in `lib.rs` only moves accounts and money.

use pinocchio::{program_error::ProgramError, pubkey::Pubkey};

pub const SEED_LEASH: &[u8] = b"leash";
pub const SEED_REQUEST: &[u8] = b"request";

pub const IX_CREATE: u8 = 0;
pub const IX_PAY: u8 = 1;
pub const IX_UPDATE: u8 = 2;
pub const IX_SET_FROZEN: u8 = 3;
pub const IX_WITHDRAW: u8 = 4;
pub const IX_REQUEST: u8 = 5;
pub const IX_APPROVE: u8 = 6;
pub const IX_DENY: u8 = 7;

/// Policy flags.
pub const FLAG_TRIPWIRE: u8 = 1 << 0; // a violation freezes the leash instead of just failing
pub const FLAG_ALLOW_ANY: u8 = 1 << 1; // skip the recipient allow-list (budgets still apply)

pub const MAX_ALLOW: usize = 8;
pub const MIN_PERIOD: i64 = 60;
pub const MAX_PERIOD: i64 = 30 * 86_400;

/// Event tags written with `sol_log_data(["leash", tag, ...])`.
pub const EV_PAY: u8 = 1;
pub const EV_VIOLATION: u8 = 2;
pub const EV_FROZEN: u8 = 3;
pub const EV_REQUEST: u8 = 4;
pub const EV_APPROVED: u8 = 5;
pub const EV_DENIED: u8 = 6;
pub const EV_WITHDRAW: u8 = 7;
pub const EV_POLICY: u8 = 8;
pub const EV_CREATED: u8 = 9;

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LeashError {
    BadData = 1,
    BadLeashAddress = 2,
    NotLeash = 3,
    NotOwner = 4,
    NotAgent = 5,
    Frozen = 6,
    NotAllowlisted = 7,
    OverPeriodCap = 8,
    NeedsApproval = 9,
    InsufficientFunds = 10,
    BadPolicy = 11,
    BadRequestAddress = 12,
    RequestMismatch = 13,
    NotGuardian = 14,
    BadTokenAccount = 15,
    WrongMint = 16,
    ZeroAmount = 17,
    WrongAsset = 18,
}

impl From<LeashError> for ProgramError {
    fn from(e: LeashError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ---------------------------------------------------------------- byte helpers

pub fn rd_u64(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
pub fn rd_i64(d: &[u8], o: usize) -> i64 {
    i64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
pub fn wr_u64(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
pub fn wr_i64(d: &mut [u8], o: usize, v: i64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
pub fn rd_key(d: &[u8], o: usize) -> Pubkey {
    d[o..o + 32].try_into().unwrap()
}

// ---------------------------------------------------------------- leash layout

/// Leash account (PDA ["leash", owner, agent]); it is also the SOL vault and the authority
/// of the token vault.
pub mod layout {
    pub const DISC: &[u8; 8] = b"LEASHv01";
    pub const BUMP: usize = 8;
    pub const FLAGS: usize = 9;
    pub const FROZEN: usize = 10;
    pub const ALLOW_N: usize = 11;
    pub const OWNER: usize = 16;
    pub const AGENT: usize = 48;
    pub const GUARDIAN: usize = 80;
    pub const MINT: usize = 112;
    pub const PER_TX: usize = 144;
    pub const PERIOD_CAP: usize = 152;
    pub const PERIOD_SECS: usize = 160;
    pub const PERIOD_START: usize = 168;
    pub const SPENT: usize = 176;
    pub const TOTAL_SPENT: usize = 184;
    pub const PAYMENTS: usize = 192;
    pub const VIOLATIONS: usize = 200;
    pub const NONCE: usize = 208;
    pub const LAST_VIOLATION: usize = 216; // u64: code
    pub const CREATED_AT: usize = 224;
    pub const LAST_PAY_AT: usize = 232;
    pub const ALLOW: usize = 240;
    pub const LEN: usize = ALLOW + 32 * super::MAX_ALLOW; // 496
}

/// Approval request (PDA ["request", leash, nonce]).
pub mod req {
    pub const DISC: &[u8; 8] = b"LEASHREQ";
    pub const BUMP: usize = 8;
    pub const LEASH: usize = 16;
    pub const DEST: usize = 48;
    pub const AMOUNT: usize = 80;
    pub const REFERENCE: usize = 88;
    pub const NONCE: usize = 120;
    pub const CREATED_AT: usize = 128;
    pub const LEN: usize = 136;
}

/// Spending policy as sent in Create / Update instruction data.
#[derive(Clone, Debug, PartialEq)]
pub struct Policy {
    pub per_tx: u64,
    pub period_cap: u64,
    pub period_secs: i64,
    pub flags: u8,
    pub guardian: Pubkey,
    pub allow: [[u8; 32]; MAX_ALLOW],
    pub allow_n: u8,
}

/// per_tx u64 | period_cap u64 | period_secs i64 | flags u8 | guardian [32] | n u8 | n * [32]
pub const POLICY_FIXED: usize = 8 + 8 + 8 + 1 + 32 + 1;

impl Policy {
    pub fn parse(d: &[u8]) -> Result<Self, ProgramError> {
        if d.len() < POLICY_FIXED {
            return Err(LeashError::BadData.into());
        }
        let n = d[POLICY_FIXED - 1] as usize;
        if n > MAX_ALLOW || d.len() != POLICY_FIXED + 32 * n {
            return Err(LeashError::BadData.into());
        }
        let mut allow = [[0u8; 32]; MAX_ALLOW];
        for (i, slot) in allow.iter_mut().enumerate().take(n) {
            slot.copy_from_slice(&d[POLICY_FIXED + 32 * i..POLICY_FIXED + 32 * (i + 1)]);
        }
        let p = Policy {
            per_tx: rd_u64(d, 0),
            period_cap: rd_u64(d, 8),
            period_secs: rd_i64(d, 16),
            flags: d[24],
            guardian: rd_key(d, 25),
            allow,
            allow_n: n as u8,
        };
        p.validate()?;
        Ok(p)
    }

    pub fn validate(&self) -> Result<(), ProgramError> {
        let flags_ok = self.flags & !(FLAG_TRIPWIRE | FLAG_ALLOW_ANY) == 0;
        let period_ok = (MIN_PERIOD..=MAX_PERIOD).contains(&self.period_secs);
        let caps_ok = self.per_tx > 0 && self.period_cap >= self.per_tx;
        let list_ok = self.flags & FLAG_ALLOW_ANY != 0 || self.allow_n > 0;
        if flags_ok && period_ok && caps_ok && list_ok {
            Ok(())
        } else {
            Err(LeashError::BadPolicy.into())
        }
    }

    pub fn write(&self, d: &mut [u8]) {
        use layout::*;
        d[FLAGS] = self.flags;
        d[ALLOW_N] = self.allow_n;
        d[GUARDIAN..GUARDIAN + 32].copy_from_slice(&self.guardian);
        wr_u64(d, PER_TX, self.per_tx);
        wr_u64(d, PERIOD_CAP, self.period_cap);
        wr_i64(d, PERIOD_SECS, self.period_secs);
        for (i, k) in self.allow.iter().enumerate() {
            d[ALLOW + 32 * i..ALLOW + 32 * (i + 1)].copy_from_slice(k);
        }
    }
}

pub fn init_leash(d: &mut [u8], bump: u8, owner: &Pubkey, agent: &Pubkey, mint: &Pubkey, p: &Policy, now: i64) {
    use layout::*;
    d.fill(0);
    d[..8].copy_from_slice(DISC);
    d[BUMP] = bump;
    d[OWNER..OWNER + 32].copy_from_slice(owner);
    d[AGENT..AGENT + 32].copy_from_slice(agent);
    d[MINT..MINT + 32].copy_from_slice(mint);
    p.write(d);
    wr_i64(d, PERIOD_START, now);
    wr_i64(d, CREATED_AT, now);
}

pub fn check_leash(d: &[u8]) -> Result<(), ProgramError> {
    if d.len() == layout::LEN && &d[..8] == layout::DISC {
        Ok(())
    } else {
        Err(LeashError::NotLeash.into())
    }
}

pub fn is_sol(d: &[u8]) -> bool {
    d[layout::MINT..layout::MINT + 32] == [0u8; 32]
}

pub fn allowed(d: &[u8], wallet: &Pubkey) -> bool {
    if d[layout::FLAGS] & FLAG_ALLOW_ANY != 0 {
        return true;
    }
    let n = d[layout::ALLOW_N] as usize;
    (0..n.min(MAX_ALLOW)).any(|i| &d[layout::ALLOW + 32 * i..layout::ALLOW + 32 * (i + 1)] == wallet)
}

/// What the program does with a payment attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Move the money.
    Pay,
    /// The tx fails with this error; nothing changes (honest mistakes, frozen leash).
    Reject(LeashError),
    /// A policy violation. Without the tripwire the tx fails with this error; with it the
    /// leash freezes itself, records the violation, and the tx *succeeds* so the freeze sticks.
    Violation(LeashError),
}

/// Decide a direct `Pay` from the agent. Rolls the spending window as a side effect.
pub fn decide_pay(d: &mut [u8], amount: u64, wallet: &Pubkey, now: i64) -> Verdict {
    use layout::*;
    if d[FROZEN] != 0 {
        return Verdict::Reject(LeashError::Frozen);
    }
    if amount == 0 {
        return Verdict::Reject(LeashError::ZeroAmount);
    }
    if !allowed(d, wallet) {
        return Verdict::Violation(LeashError::NotAllowlisted);
    }
    if amount > rd_u64(d, PER_TX) {
        // Big payments are legitimate but need a human: the agent should file a request.
        return Verdict::Reject(LeashError::NeedsApproval);
    }
    roll_window(d, now);
    let spent = rd_u64(d, SPENT);
    if amount > rd_u64(d, PERIOD_CAP).saturating_sub(spent) {
        // A runaway loop or a slow drain: budget exhausted.
        return Verdict::Violation(LeashError::OverPeriodCap);
    }
    Verdict::Pay
}

/// Decide whether the agent may file an approval request.
pub fn decide_request(d: &[u8], amount: u64, wallet: &Pubkey) -> Verdict {
    if d[layout::FROZEN] != 0 {
        return Verdict::Reject(LeashError::Frozen);
    }
    if amount == 0 {
        return Verdict::Reject(LeashError::ZeroAmount);
    }
    if !allowed(d, wallet) {
        return Verdict::Violation(LeashError::NotAllowlisted);
    }
    Verdict::Pay
}

pub fn roll_window(d: &mut [u8], now: i64) {
    use layout::*;
    let start = rd_i64(d, PERIOD_START);
    let len = rd_i64(d, PERIOD_SECS).max(1);
    if now >= start.saturating_add(len) {
        // Align to the period grid so windows don't drift with payment timing.
        let k = (now - start) / len;
        wr_i64(d, PERIOD_START, start + k * len);
        wr_u64(d, SPENT, 0);
    }
}

/// Book a payment that went out. `budgeted` = counts toward the period budget (direct pays);
/// owner-approved requests don't.
pub fn record_pay(d: &mut [u8], amount: u64, now: i64, budgeted: bool) {
    use layout::*;
    if budgeted {
        wr_u64(d, SPENT, rd_u64(d, SPENT).saturating_add(amount));
    }
    wr_u64(d, TOTAL_SPENT, rd_u64(d, TOTAL_SPENT).saturating_add(amount));
    wr_u64(d, PAYMENTS, rd_u64(d, PAYMENTS).saturating_add(1));
    wr_i64(d, LAST_PAY_AT, now);
}

/// Tripwire: freeze and remember why.
pub fn record_violation(d: &mut [u8], code: LeashError) {
    use layout::*;
    d[FROZEN] = 1;
    wr_u64(d, VIOLATIONS, rd_u64(d, VIOLATIONS).saturating_add(1));
    wr_u64(d, LAST_VIOLATION, code as u64);
}

pub fn tripwire(d: &[u8]) -> bool {
    d[layout::FLAGS] & FLAG_TRIPWIRE != 0
}

/// Next request nonce (post-increment). Saturates at `u64::MAX` instead of panicking: the
/// request PDA for a repeated nonce already exists, so the request fails safely.
pub fn take_nonce(d: &mut [u8]) -> u64 {
    let n = rd_u64(d, layout::NONCE);
    wr_u64(d, layout::NONCE, n.saturating_add(1));
    n
}

pub fn init_request(r: &mut [u8], bump: u8, leash: &Pubkey, dest: &Pubkey, amount: u64, reference: &[u8; 32], nonce: u64, now: i64) {
    use req::*;
    r.fill(0);
    r[..8].copy_from_slice(DISC);
    r[BUMP] = bump;
    r[LEASH..LEASH + 32].copy_from_slice(leash);
    r[DEST..DEST + 32].copy_from_slice(dest);
    wr_u64(r, AMOUNT, amount);
    r[REFERENCE..REFERENCE + 32].copy_from_slice(reference);
    wr_u64(r, NONCE, nonce);
    wr_i64(r, CREATED_AT, now);
}

pub fn check_request(r: &[u8], leash: &Pubkey) -> Result<(), ProgramError> {
    if r.len() != req::LEN || &r[..8] != req::DISC {
        return Err(LeashError::RequestMismatch.into());
    }
    if &r[req::LEASH..req::LEASH + 32] != leash {
        return Err(LeashError::RequestMismatch.into());
    }
    Ok(())
}

// ---------------------------------------------------------------- SPL token accounts

/// Fields of an SPL Token / Token-2022 account: mint, owner, amount.
pub fn token_fields(d: &[u8]) -> Result<(Pubkey, Pubkey, u64), ProgramError> {
    if d.len() < 165 {
        return Err(LeashError::BadTokenAccount.into());
    }
    Ok((rd_key(d, 0), rd_key(d, 32), rd_u64(d, 64)))
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    #[test]
    fn maximum_cap_still_checks_remaining_budget() {
        let mut d = [0u8; layout::LEN];
        d[layout::FLAGS] = FLAG_ALLOW_ANY;
        wr_u64(&mut d, layout::PER_TX, 2);
        wr_u64(&mut d, layout::PERIOD_CAP, u64::MAX);
        wr_u64(&mut d, layout::SPENT, u64::MAX - 1);
        assert_eq!(decide_pay(&mut d, 2, &[0; 32], 0), Verdict::Violation(LeashError::OverPeriodCap));
    }

    use super::*;

    const OWNER: Pubkey = [1; 32];
    const AGENT: Pubkey = [2; 32];
    const SHOP: Pubkey = [3; 32];
    const THIEF: Pubkey = [9; 32];

    fn policy(flags: u8) -> Policy {
        let mut allow = [[0u8; 32]; MAX_ALLOW];
        allow[0] = SHOP;
        Policy { per_tx: 100, period_cap: 250, period_secs: 3600, flags, guardian: [0; 32], allow, allow_n: 1 }
    }

    fn leash(flags: u8) -> Vec<u8> {
        let mut d = vec![0u8; layout::LEN];
        init_leash(&mut d, 254, &OWNER, &AGENT, &[0; 32], &policy(flags), 1_000);
        d
    }

    fn encode(p: &Policy) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&p.per_tx.to_le_bytes());
        v.extend_from_slice(&p.period_cap.to_le_bytes());
        v.extend_from_slice(&p.period_secs.to_le_bytes());
        v.push(p.flags);
        v.extend_from_slice(&p.guardian);
        v.push(p.allow_n);
        for k in p.allow.iter().take(p.allow_n as usize) {
            v.extend_from_slice(k);
        }
        v
    }

    #[test]
    fn layout_fits() {
        assert_eq!(layout::LEN, 496);
        assert!(layout::ALLOW >= layout::LAST_PAY_AT + 8);
        assert_eq!(req::LEN, req::CREATED_AT + 8);
    }

    #[test]
    fn policy_roundtrip_and_validation() {
        let p = policy(FLAG_TRIPWIRE);
        assert_eq!(Policy::parse(&encode(&p)).unwrap(), p);
        let mut bad = p.clone();
        bad.period_cap = 50; // below per-tx cap
        assert!(Policy::parse(&encode(&bad)).is_err());
        let mut bad = p.clone();
        bad.period_secs = 5;
        assert!(Policy::parse(&encode(&bad)).is_err());
        let mut bad = p.clone();
        bad.allow_n = 0; // no allow-list and not allow-any
        assert!(Policy::parse(&encode(&bad)).is_err());
        let mut ok = bad.clone();
        ok.flags = FLAG_ALLOW_ANY;
        assert!(Policy::parse(&encode(&ok)).is_ok());
        let mut bad = p.clone();
        bad.flags = 0x80;
        assert!(Policy::parse(&encode(&bad)).is_err());
        // length must match n exactly
        let mut v = encode(&p);
        v.push(0);
        assert!(Policy::parse(&v).is_err());
    }

    #[test]
    fn pays_within_policy_and_books_it() {
        let mut d = leash(FLAG_TRIPWIRE);
        assert_eq!(decide_pay(&mut d, 100, &SHOP, 1_010), Verdict::Pay);
        record_pay(&mut d, 100, 1_010, true);
        assert_eq!(rd_u64(&d, layout::SPENT), 100);
        assert_eq!(rd_u64(&d, layout::PAYMENTS), 1);
        assert_eq!(rd_u64(&d, layout::TOTAL_SPENT), 100);
    }

    #[test]
    fn unknown_recipient_is_a_violation() {
        let mut d = leash(FLAG_TRIPWIRE);
        assert_eq!(decide_pay(&mut d, 1, &THIEF, 1_010), Verdict::Violation(LeashError::NotAllowlisted));
        assert_eq!(decide_request(&d, 1, &THIEF), Verdict::Violation(LeashError::NotAllowlisted));
        record_violation(&mut d, LeashError::NotAllowlisted);
        assert_eq!(d[layout::FROZEN], 1);
        assert_eq!(rd_u64(&d, layout::LAST_VIOLATION), 7);
        // Once frozen, even good payments are rejected.
        assert_eq!(decide_pay(&mut d, 1, &SHOP, 1_020), Verdict::Reject(LeashError::Frozen));
        assert_eq!(decide_request(&d, 1, &SHOP), Verdict::Reject(LeashError::Frozen));
    }

    #[test]
    fn big_payment_needs_approval_not_a_violation() {
        let mut d = leash(FLAG_TRIPWIRE);
        assert_eq!(decide_pay(&mut d, 101, &SHOP, 1_010), Verdict::Reject(LeashError::NeedsApproval));
        assert_eq!(decide_request(&d, 10_000, &SHOP), Verdict::Pay);
    }

    #[test]
    fn budget_exhaustion_trips_and_window_resets() {
        let mut d = leash(FLAG_TRIPWIRE);
        for t in [1_010, 1_020] {
            assert_eq!(decide_pay(&mut d, 100, &SHOP, t), Verdict::Pay);
            record_pay(&mut d, 100, t, true);
        }
        assert_eq!(decide_pay(&mut d, 60, &SHOP, 1_030), Verdict::Violation(LeashError::OverPeriodCap));
        assert_eq!(decide_pay(&mut d, 50, &SHOP, 1_030), Verdict::Pay);
        // Next hour: budget is back, and the window start is aligned to the grid.
        assert_eq!(decide_pay(&mut d, 100, &SHOP, 1_000 + 3 * 3600 + 5), Verdict::Pay);
        assert_eq!(rd_u64(&d, layout::SPENT), 0);
        assert_eq!(rd_i64(&d, layout::PERIOD_START), 1_000 + 3 * 3600);
    }

    #[test]
    fn approved_requests_do_not_eat_the_budget() {
        let mut d = leash(0);
        record_pay(&mut d, 5_000, 1_010, false);
        assert_eq!(rd_u64(&d, layout::SPENT), 0);
        assert_eq!(rd_u64(&d, layout::TOTAL_SPENT), 5_000);
    }

    #[test]
    fn allow_any_skips_the_list_but_not_the_budget() {
        let mut p = policy(FLAG_ALLOW_ANY);
        p.allow_n = 0;
        let mut d = vec![0u8; layout::LEN];
        init_leash(&mut d, 1, &OWNER, &AGENT, &[0; 32], &p, 0);
        assert_eq!(decide_pay(&mut d, 100, &THIEF, 10), Verdict::Pay);
        record_pay(&mut d, 100, 10, true);
        record_pay(&mut d, 100, 10, true);
        assert_eq!(decide_pay(&mut d, 100, &THIEF, 10), Verdict::Violation(LeashError::OverPeriodCap));
    }

    #[test]
    fn zero_and_nonces() {
        let mut d = leash(0);
        assert_eq!(decide_pay(&mut d, 0, &SHOP, 1_010), Verdict::Reject(LeashError::ZeroAmount));
        assert_eq!(take_nonce(&mut d), 0);
        assert_eq!(take_nonce(&mut d), 1);
        assert!(check_leash(&d).is_ok());
        assert!(!tripwire(&d));
        assert!(is_sol(&d));
    }

    #[test]
    fn counters_saturate_instead_of_panicking() {
        let mut d = leash(FLAG_TRIPWIRE);
        wr_u64(&mut d, layout::PAYMENTS, u64::MAX);
        wr_u64(&mut d, layout::TOTAL_SPENT, u64::MAX - 1);
        record_pay(&mut d, 10, 1_010, true);
        assert_eq!(rd_u64(&d, layout::PAYMENTS), u64::MAX);
        assert_eq!(rd_u64(&d, layout::TOTAL_SPENT), u64::MAX);
        wr_u64(&mut d, layout::VIOLATIONS, u64::MAX);
        record_violation(&mut d, LeashError::OverPeriodCap);
        assert_eq!(rd_u64(&d, layout::VIOLATIONS), u64::MAX);
        wr_u64(&mut d, layout::NONCE, u64::MAX);
        assert_eq!(take_nonce(&mut d), u64::MAX);
        assert_eq!(rd_u64(&d, layout::NONCE), u64::MAX);
    }

    #[test]
    fn allow_list_ignores_extra_slots_and_handles_empty_lists() {
        let mut d = leash(FLAG_TRIPWIRE);
        d[layout::ALLOW_N] = 0;
        assert!(!allowed(&d, &SHOP));
        // A malformed account claiming more entries than exist cannot read out of bounds.
        d[layout::ALLOW_N] = 255;
        assert!(allowed(&d, &SHOP));
        assert!(!allowed(&d, &THIEF));
        let mut any = leash(FLAG_ALLOW_ANY);
        any[layout::ALLOW_N] = 0;
        assert!(allowed(&any, &THIEF));
    }

    #[test]
    fn window_rolls_on_aligned_period_boundaries() {
        let mut d = leash(FLAG_TRIPWIRE);
        let start = rd_i64(&d, layout::PERIOD_START);
        record_pay(&mut d, 40, start + 10, true);
        roll_window(&mut d, start + 3599);
        assert_eq!(rd_u64(&d, layout::SPENT), 40);
        assert_eq!(rd_i64(&d, layout::PERIOD_START), start);
        // Jumping several periods ahead realigns to the grid and clears the window.
        roll_window(&mut d, start + 5 * 3600 + 123);
        assert_eq!(rd_u64(&d, layout::SPENT), 0);
        assert_eq!(rd_i64(&d, layout::PERIOD_START), start + 5 * 3600);
        roll_window(&mut d, start + 5 * 3600 + 4000);
        assert_eq!(rd_i64(&d, layout::PERIOD_START), start + 6 * 3600);
    }

    #[test]
    fn policy_write_clears_removed_allow_entries() {
        let mut d = leash(FLAG_TRIPWIRE);
        let mut p = policy(FLAG_TRIPWIRE);
        p.allow[1] = THIEF;
        p.allow_n = 2;
        p.write(&mut d);
        assert!(allowed(&d, &THIEF));
        let shorter = policy(FLAG_TRIPWIRE);
        shorter.write(&mut d);
        assert_eq!(d[layout::ALLOW_N], 1);
        assert!(allowed(&d, &SHOP));
        assert!(!allowed(&d, &THIEF));
    }

    #[test]
    fn token_fields_reject_short_accounts() {
        assert!(token_fields(&[0u8; 164]).is_err());
        let mut data = [0u8; 165];
        data[..32].copy_from_slice(&OWNER);
        data[32..64].copy_from_slice(&AGENT);
        wr_u64(&mut data, 64, 1234);
        assert_eq!(token_fields(&data).unwrap(), (OWNER, AGENT, 1234));
    }

    #[test]
    fn requests_bind_to_their_leash() {
        let mut r = vec![0u8; req::LEN];
        init_request(&mut r, 7, &[4; 32], &SHOP, 500, &[8; 32], 3, 99);
        assert!(check_request(&r, &[4; 32]).is_ok());
        assert!(check_request(&r, &[5; 32]).is_err());
        assert_eq!(rd_u64(&r, req::AMOUNT), 500);
        assert_eq!(rd_key(&r, req::DEST), SHOP);
    }
}
