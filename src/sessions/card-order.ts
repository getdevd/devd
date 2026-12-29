/**
 * The card order guidance of the EM and TL role text, and the line in `roles/tl.md` that points
 * to it. `roles/em-reference.md` and `roles/tl-reference.md` hold the block as written here. The role
 * texts are imported as files, so a unit test keeps the copies equal to this source.
 */
export const CARD_ORDER = `## Card order

To put named cards first, run \`devd card next <id>...\`. \`rank.keys\` sets the whole order. When the pinned work is done, clear the list with \`devd card next --clear\`. Example: after a release, pin the open bugs; set \`rank.keys\` to put \`bug\` before \`milestone\` when bugs must win.
`;

export const CARD_ORDER_POINTER = "- Card order and `rank.keys`: read roles/tl-reference.md.";
