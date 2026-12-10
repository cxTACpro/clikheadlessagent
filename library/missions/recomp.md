# mission memory: recomp boot chain (2026-12-10)

Canonical detailed context lives in `recomp/clik/RECOMP_MISSION.md`.
This entry is the fleet-level scar tissue summary.

## current truth

- constructor-36 wall: fixed by pool-zone free quarantine.
- constructor-269 wall: fixed by making semantic interception targets visible
  to hooks. `fn4d9c130` inside JIT cluster bypassed Python pool-free guard;
  ownership assertion `int3` skipped epilogue, leaving rsp 0x50 low.
- permanent fix: `llvmcluster.py` auto-excludes semantic-boundary functions
  (`CLUSTEXCLAUTO` default 1). x289 passed constructor-269 without manual env.
- constructors now pass through `INITTERM ok fn_5f3b7d0 [1114]`.
- active frontier: post-constructor startup wall in x288/x289. first fault:
  AV at JIT/host rip, `avtarget=0xfffffffffffffff8`, immediately after bad
  `CreateFileW` path/marshal behavior near `fn_5ea6910` ring context.

## fleet doctrine for this mission

- agents must read `recomp/clik/RECOMP_MISSION.md` first.
- agents never rerun full boots unless explicitly instructed.
- agents produce measurements or citations, not architecture opinions.
- any claim contradicting STATE.md must name the exact evidence that falsifies
  the old entry.
- trap/int3 semantics and hook/cluster visibility are first-class suspects
  whenever callee-saved state or rsp looks impossible.
