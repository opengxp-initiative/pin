/**
 * The only email Pin sends. It has a title from a fixed list and one deep link; there is deliberately no parameter
 * through which model output, source text, file names or any user-authored text could enter the message.
 */
export function renderEmail(title: string, link: string, kind: 'notification' | 'test' = 'notification') {
  const why =
    kind === 'test'
      ? 'This message confirms that Pin can send email through the provider an administrator configured.'
      : 'You receive this because you turned on this notification in Settings > Notifications.';
  return {
    subject: title,
    text: [title, '', `Open in Pin: ${link}`, '', why, 'Pin never emails drafts, documents or model output.', ''].join(
      '\n',
    ),
  };
}
