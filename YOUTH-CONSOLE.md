# Youth Console build of SolidSDR

This fork of [daveisadork/solid-sdr](https://github.com/daveisadork/solid-sdr) carries the
radio-access changes the Youth Console needs (gateway login, per-operator command
restrictions, hidden admin-only settings). Branch `main` mirrors upstream; branch `yc`
is upstream plus our changes.

## Tags

`vX.Y.Z-ycN` = upstream release `vX.Y.Z` with our changes, revision `N`.
The Youth Console admin page (Maintenance → SolidSDR) offers the newest `-yc` tag and
builds exactly that tag; nothing else on this repository is used.

## Moving to a new upstream release

    git remote add upstream https://github.com/daveisadork/solid-sdr   # once
    git fetch upstream --tags
    git checkout yc
    git merge vX.Y.Z            # resolve conflicts, keep our restrictions
    # check apps/server/internal/rtc/restrict.go against new radio commands
    cd apps/server && go test ./... && cd ../.. && pnpm install && pnpm --filter web build
    git tag vX.Y.Z-yc1 && git push origin yc vX.Y.Z-yc1

A change to our part only (same upstream release): commit on `yc`, tag `vX.Y.Z-yc<N+1>`.
