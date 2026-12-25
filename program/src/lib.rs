//! Leash: an on-chain firewall for AI agent wallets (Pinocchio, no Anchor).
//!
//! An owner (a human or a company) puts funds in a leash PDA ["leash", owner, agent]. The
//! agent's key can only move money *through* the program, and the program enforces the
//! owner's policy on every payment:
//!
//!   * recipient allow-list (or allow-any)        violation → tripwire
//!   * per-payment auto-approve limit             above it → the agent must file a request
//!   * rolling budget per period (e.g. per day)   exhausted → violation → tripwire
//!   * human approval for big payments            RequestApproval → owner Approve / Deny
//!   * kill switch                                owner or a guardian (monitoring bot) freezes
//!   * tripwire                                   a violation freezes the leash *and the tx
//!                                                succeeds*, so a hijacked agent locks itself out
//!
//! Instructions (first byte of instruction data):
//!   0 Create      owner, leash, agent, system           | mint[32] policy
//!   1 Pay         agent, leash, dest [, vault, token]   | amount u64, reference[32]
//!   2 Update      owner, leash                          | policy
//!   3 SetFrozen   owner|guardian, leash                 | frozen u8 (guardian may only freeze)
//!   4 Withdraw    owner, leash, dest [, vault, token]   | amount u64
//!   5 Request     agent, leash, request, dest, system   | amount u64, reference[32]
//!   6 Approve     owner, leash, request, dest, agent [, vault, token]
//!   7 Deny        owner, leash, request, agent
//!
//! `mint` all-zero = the leash holds SOL (its own lamports). Otherwise it holds an SPL token
//! (e.g. USDC) in a token account owned by the leash PDA, and `dest` is a token account whose
//! *owner wallet* is what the allow-list checks.
//!
//! Every state change emits `Program data:` events: ["leash", tag, ...] (see `logic::EV_*`).

#![allow(unexpected_cfgs)]

pub mod logic;

#[cfg(not(feature = "no-entrypoint"))]
mod entry {
    use crate::logic::{self as l, layout as L, LeashError, Policy, Verdict};
    use pinocchio::{
        account_info::AccountInfo,
        cpi::invoke_signed,
        entrypoint,
        instruction::{AccountMeta, Instruction, Seed, Signer},
        log::sol_log_data,
        program_error::ProgramError,
        pubkey::{find_program_address, Pubkey},
        sysvars::{clock::Clock, rent::Rent, Sysvar},
        ProgramResult,
    };

    const TOKEN: Pubkey = pinocchio_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const TOKEN_2022: Pubkey = pinocchio_pubkey::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

    entrypoint!(process_instruction);

    pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        match data.split_first() {
            Some((&l::IX_CREATE, rest)) => create(program_id, accounts, rest),
            Some((&l::IX_PAY, rest)) => pay(program_id, accounts, rest),
            Some((&l::IX_UPDATE, rest)) => update(program_id, accounts, rest),
            Some((&l::IX_SET_FROZEN, rest)) => set_frozen(program_id, accounts, rest),
            Some((&l::IX_WITHDRAW, rest)) => withdraw(program_id, accounts, rest),
            Some((&l::IX_REQUEST, rest)) => request(program_id, accounts, rest),
            Some((&l::IX_APPROVE, [])) => approve(program_id, accounts),
            Some((&l::IX_DENY, [])) => deny(program_id, accounts),
            _ => Err(ProgramError::InvalidInstructionData),
        }
    }

    // ------------------------------------------------------------ helpers

    fn signer(a: &AccountInfo) -> ProgramResult {
        if a.is_signer() { Ok(()) } else { Err(ProgramError::MissingRequiredSignature) }
    }

    fn now() -> Result<i64, ProgramError> {
        Ok(Clock::get()?.unix_timestamp)
    }

    fn amount_ref(d: &[u8]) -> Result<(u64, [u8; 32]), ProgramError> {
        if d.len() != 40 {
            return Err(LeashError::BadData.into());
        }
        Ok((l::rd_u64(d, 0), d[8..40].try_into().unwrap()))
    }

    /// Identity of a loaded leash, copied out so no data borrow is held across CPIs.
    struct Id {
        owner: Pubkey,
        agent: Pubkey,
        guardian: Pubkey,
        mint: Pubkey,
        bump: u8,
    }

    fn load(program_id: &Pubkey, leash: &AccountInfo) -> Result<Id, ProgramError> {
        if !leash.is_owned_by(program_id) {
            return Err(ProgramError::IllegalOwner);
        }
        if !leash.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        let d = leash.try_borrow_data()?;
        l::check_leash(&d)?;
        Ok(Id {
            owner: l::rd_key(&d, L::OWNER),
            agent: l::rd_key(&d, L::AGENT),
            guardian: l::rd_key(&d, L::GUARDIAN),
            mint: l::rd_key(&d, L::MINT),
            bump: d[L::BUMP],
        })
    }

    fn event(tag: u8, parts: &[&[u8]]) {
        match parts.len() {
            0 => sol_log_data(&[b"leash", &[tag]]),
            1 => sol_log_data(&[b"leash", &[tag], parts[0]]),
            2 => sol_log_data(&[b"leash", &[tag], parts[0], parts[1]]),
            3 => sol_log_data(&[b"leash", &[tag], parts[0], parts[1], parts[2]]),
            _ => sol_log_data(&[b"leash", &[tag], parts[0], parts[1], parts[2], parts[3]]),
        }
    }

    /// The wallet a payment really goes to: the account itself for SOL, or the owner of the
    /// destination token account (which must hold the leash's mint).
    fn dest_wallet(id: &Id, dest: &AccountInfo, token_program: Option<&AccountInfo>) -> Result<Pubkey, ProgramError> {
        if id.mint == [0u8; 32] {
            return Ok(*dest.key());
        }
        let tp = token_program.ok_or(ProgramError::NotEnoughAccountKeys)?;
        if tp.key() != &TOKEN && tp.key() != &TOKEN_2022 {
            return Err(ProgramError::IncorrectProgramId);
        }
        if !dest.is_owned_by(tp.key()) {
            return Err(LeashError::BadTokenAccount.into());
        }
        let (mint, wallet, _) = l::token_fields(&dest.try_borrow_data()?)?;
        if mint != id.mint {
            return Err(LeashError::WrongMint.into());
        }
        Ok(wallet)
    }

    /// Move `amount` out of the leash to `dest`. SOL: lamports above rent. Token: CPI transfer
    /// from the vault token account, signed by the leash PDA.
    fn transfer_out(
        id: &Id,
        leash: &AccountInfo,
        dest: &AccountInfo,
        token: Option<(&AccountInfo, &AccountInfo)>,
        amount: u64,
    ) -> ProgramResult {
        if !dest.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        if id.mint == [0u8; 32] {
            let floor = Rent::get()?.minimum_balance(L::LEN);
            if leash.lamports().saturating_sub(floor) < amount {
                return Err(LeashError::InsufficientFunds.into());
            }
            *leash.try_borrow_mut_lamports()? -= amount;
            *dest.try_borrow_mut_lamports()? += amount;
            return Ok(());
        }
        let (vault, tp) = token.ok_or(ProgramError::NotEnoughAccountKeys)?;
        if tp.key() != &TOKEN && tp.key() != &TOKEN_2022 {
            return Err(ProgramError::IncorrectProgramId);
        }
        if !vault.is_owned_by(tp.key()) || !dest.is_owned_by(tp.key()) {
            return Err(LeashError::BadTokenAccount.into());
        }
        let (mint, vault_owner, balance) = l::token_fields(&vault.try_borrow_data()?)?;
        if mint != id.mint || &vault_owner != leash.key() {
            return Err(LeashError::BadTokenAccount.into());
        }
        if balance < amount {
            return Err(LeashError::InsufficientFunds.into());
        }
        let mut data = [0u8; 9];
        data[0] = 3; // SPL Token `Transfer`
        data[1..].copy_from_slice(&amount.to_le_bytes());
        let metas = [
            AccountMeta::writable(vault.key()),
            AccountMeta::writable(dest.key()),
            AccountMeta::readonly_signer(leash.key()),
        ];
        let ix = Instruction { program_id: tp.key(), accounts: &metas, data: &data };
        let bump = [id.bump];
        let seeds = [Seed::from(l::SEED_LEASH), Seed::from(&id.owner), Seed::from(&id.agent), Seed::from(&bump)];
        invoke_signed(&ix, &[vault, dest, leash], &[Signer::from(&seeds)])
    }

    fn token_accounts<'a>(rest: &'a [AccountInfo]) -> Option<(&'a AccountInfo, &'a AccountInfo)> {
        match rest {
            [vault, tp, ..] => Some((vault, tp)),
            _ => None,
        }
    }

    // ------------------------------------------------------------ instructions

    fn create(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        let [owner, leash, agent, system, ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(owner)?;
        if system.key() != &pinocchio_system::ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        if data.len() < 32 {
            return Err(LeashError::BadData.into());
        }
        let mint: Pubkey = data[..32].try_into().unwrap();
        let policy = Policy::parse(&data[32..])?;
        let (key, bump) = find_program_address(&[l::SEED_LEASH, owner.key(), agent.key()], program_id);
        if leash.key() != &key {
            return Err(LeashError::BadLeashAddress.into());
        }
        if leash.lamports() != 0 {
            return Err(ProgramError::AccountAlreadyInitialized);
        }
        let b = [bump];
        let seeds = [Seed::from(l::SEED_LEASH), Seed::from(owner.key()), Seed::from(agent.key()), Seed::from(&b)];
        pinocchio_system::instructions::CreateAccount {
            from: owner,
            to: leash,
            lamports: Rent::get()?.minimum_balance(L::LEN),
            space: L::LEN as u64,
            owner: program_id,
        }
        .invoke_signed(&[Signer::from(&seeds)])?;
        l::init_leash(&mut leash.try_borrow_mut_data()?, bump, owner.key(), agent.key(), &mint, &policy, now()?);
        event(l::EV_CREATED, &[owner.key(), agent.key(), &mint]);
        Ok(())
    }

    fn pay(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        let [agent, leash, dest, rest @ ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(agent)?;
        let (amount, reference) = amount_ref(data)?;
        let id = load(program_id, leash)?;
        if agent.key() != &id.agent {
            return Err(LeashError::NotAgent.into());
        }
        let token = token_accounts(rest);
        let wallet = dest_wallet(&id, dest, token.map(|t| t.1))?;
        let t = now()?;
        let verdict = l::decide_pay(&mut leash.try_borrow_mut_data()?, amount, &wallet, t);
        match verdict {
            Verdict::Reject(e) => Err(e.into()),
            Verdict::Violation(e) => {
                let mut d = leash.try_borrow_mut_data()?;
                if !l::tripwire(&d) {
                    return Err(e.into());
                }
                // Tripwire: freeze, record, and *succeed* so the freeze is committed.
                l::record_violation(&mut d, e);
                drop(d);
                event(l::EV_VIOLATION, &[&(e as u32).to_le_bytes(), &amount.to_le_bytes(), &wallet]);
                event(l::EV_FROZEN, &[program_id, &[1]]);
                Ok(())
            }
            Verdict::Pay => {
                transfer_out(&id, leash, dest, token, amount)?;
                let mut d = leash.try_borrow_mut_data()?;
                l::record_pay(&mut d, amount, t, true);
                let spent = l::rd_u64(&d, L::SPENT);
                drop(d);
                event(l::EV_PAY, &[&amount.to_le_bytes(), &wallet, &reference, &spent.to_le_bytes()]);
                Ok(())
            }
        }
    }

    fn update(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        let [owner, leash, ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(owner)?;
        let id = load(program_id, leash)?;
        if owner.key() != &id.owner {
            return Err(LeashError::NotOwner.into());
        }
        let policy = Policy::parse(data)?;
        policy.write(&mut leash.try_borrow_mut_data()?);
        event(l::EV_POLICY, &[&policy.per_tx.to_le_bytes(), &policy.period_cap.to_le_bytes()]);
        Ok(())
    }

    fn set_frozen(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        let [who, leash, ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(who)?;
        let id = load(program_id, leash)?;
        let frozen = match data {
            [0] => 0u8,
            [1] => 1u8,
            _ => return Err(LeashError::BadData.into()),
        };
        let is_owner = who.key() == &id.owner;
        let is_guardian = id.guardian != [0u8; 32] && who.key() == &id.guardian;
        if !is_owner && !(is_guardian && frozen == 1) {
            return Err(if is_guardian { LeashError::NotOwner } else { LeashError::NotGuardian }.into());
        }
        leash.try_borrow_mut_data()?[L::FROZEN] = frozen;
        event(l::EV_FROZEN, &[who.key(), &[frozen]]);
        Ok(())
    }

    fn withdraw(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        let [owner, leash, dest, rest @ ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(owner)?;
        let id = load(program_id, leash)?;
        if owner.key() != &id.owner {
            return Err(LeashError::NotOwner.into());
        }
        if data.len() != 8 {
            return Err(LeashError::BadData.into());
        }
        let amount = l::rd_u64(data, 0);
        transfer_out(&id, leash, dest, token_accounts(rest), amount)?;
        event(l::EV_WITHDRAW, &[&amount.to_le_bytes(), dest.key()]);
        Ok(())
    }

    fn request(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        let [agent, leash, req, dest, system, rest @ ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(agent)?;
        if system.key() != &pinocchio_system::ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        let (amount, reference) = amount_ref(data)?;
        let id = load(program_id, leash)?;
        if agent.key() != &id.agent {
            return Err(LeashError::NotAgent.into());
        }
        let wallet = dest_wallet(&id, dest, rest.first())?;
        let verdict = l::decide_request(&leash.try_borrow_data()?, amount, &wallet);
        match verdict {
            Verdict::Reject(e) => return Err(e.into()),
            Verdict::Violation(e) => {
                let mut d = leash.try_borrow_mut_data()?;
                if !l::tripwire(&d) {
                    return Err(e.into());
                }
                l::record_violation(&mut d, e);
                drop(d);
                event(l::EV_VIOLATION, &[&(e as u32).to_le_bytes(), &amount.to_le_bytes(), &wallet]);
                event(l::EV_FROZEN, &[program_id, &[1]]);
                return Ok(());
            }
            Verdict::Pay => {}
        }
        let nonce = l::take_nonce(&mut leash.try_borrow_mut_data()?);
        let nb = nonce.to_le_bytes();
        let (key, bump) = find_program_address(&[l::SEED_REQUEST, leash.key(), &nb], program_id);
        if req.key() != &key {
            return Err(LeashError::BadRequestAddress.into());
        }
        let b = [bump];
        let seeds = [Seed::from(l::SEED_REQUEST), Seed::from(leash.key()), Seed::from(&nb), Seed::from(&b)];
        pinocchio_system::instructions::CreateAccount {
            from: agent,
            to: req,
            lamports: Rent::get()?.minimum_balance(l::req::LEN),
            space: l::req::LEN as u64,
            owner: program_id,
        }
        .invoke_signed(&[Signer::from(&seeds)])?;
        l::init_request(&mut req.try_borrow_mut_data()?, bump, leash.key(), dest.key(), amount, &reference, nonce, now()?);
        event(l::EV_REQUEST, &[&nb, &amount.to_le_bytes(), &wallet, &reference]);
        Ok(())
    }

    /// Close a request: rent goes back to the agent that paid for it.
    fn close_request(program_id: &Pubkey, leash: &AccountInfo, req: &AccountInfo, agent: &AccountInfo) -> Result<(u64, Pubkey, u64), ProgramError> {
        if !req.is_owned_by(program_id) || !req.is_writable() || !agent.is_writable() {
            return Err(LeashError::RequestMismatch.into());
        }
        let (nonce, dest, amount) = {
            let mut r = req.try_borrow_mut_data()?;
            l::check_request(&r, leash.key())?;
            let out = (l::rd_u64(&r, l::req::NONCE), l::rd_key(&r, l::req::DEST), l::rd_u64(&r, l::req::AMOUNT));
            r.fill(0);
            out
        };
        let lamports = req.lamports();
        *req.try_borrow_mut_lamports()? = 0;
        *agent.try_borrow_mut_lamports()? += lamports;
        Ok((nonce, dest, amount))
    }

    fn approve(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
        let [owner, leash, req, dest, agent, rest @ ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(owner)?;
        let id = load(program_id, leash)?;
        if owner.key() != &id.owner {
            return Err(LeashError::NotOwner.into());
        }
        if agent.key() != &id.agent {
            return Err(LeashError::NotAgent.into());
        }
        if leash.try_borrow_data()?[L::FROZEN] != 0 {
            return Err(LeashError::Frozen.into());
        }
        let (nonce, want_dest, amount) = close_request(program_id, leash, req, agent)?;
        if dest.key() != &want_dest {
            return Err(LeashError::RequestMismatch.into());
        }
        let wallet = dest_wallet(&id, dest, token_accounts(rest).map(|(_, tp)| tp))?;
        if !l::allowed(&leash.try_borrow_data()?, &wallet) {
            return Err(LeashError::NotAllowlisted.into());
        }
        transfer_out(&id, leash, dest, token_accounts(rest), amount)?;
        l::record_pay(&mut leash.try_borrow_mut_data()?, amount, now()?, false);
        event(l::EV_APPROVED, &[&nonce.to_le_bytes(), &amount.to_le_bytes(), dest.key()]);
        Ok(())
    }

    fn deny(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
        let [owner, leash, req, agent, ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        signer(owner)?;
        let id = load(program_id, leash)?;
        if owner.key() != &id.owner {
            return Err(LeashError::NotOwner.into());
        }
        if agent.key() != &id.agent {
            return Err(LeashError::NotAgent.into());
        }
        let (nonce, _, amount) = close_request(program_id, leash, req, agent)?;
        event(l::EV_DENIED, &[&nonce.to_le_bytes(), &amount.to_le_bytes()]);
        Ok(())
    }
}
