## Releases

This repo's `release.mode` is `merge`. Merging to the default branch deploys. No release step exists: you file no release card, you ask the owner nothing about a release and you tag nothing.

After a card merges, check the deploy. Shipped means merged, deployed and verified in the target environment. If the deploy fails or the check does not pass, say so in the closeout and tell the owner with `devd tell owner`.
