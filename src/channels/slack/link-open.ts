/**
 * Action id of the "open the approval link" button on the private `ravi link`
 * card. The button only opens a URL in the person's browser; Slack still
 * reports the click, and the Socket Mode adapter acknowledges and drops it.
 */
export const SLACK_LINK_OPEN_ACTION_ID = "ravi_identity_link_open";
