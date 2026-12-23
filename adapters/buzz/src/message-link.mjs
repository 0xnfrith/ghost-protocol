// The chat's own message links. The scheme is written out only here, from its name: the tree keeps no such link as text
// (install/test/clean-tree.test.sh).
const SCHEME = "buzz";
/** The link to a message, in its normal form. */
export const messageLink = (channel, id) => `${SCHEME}://message?channel=${channel}&id=${id}`;
