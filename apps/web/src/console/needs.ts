/** What is still missing before a confirmed change can be sent, or '' when nothing is. */
export function confirmHint(reason: string, proof: unknown): string {
  if (reason.trim().length < 3) return 'Enter a reason for the change.';
  return proof ? '' : 'Confirm with your password or sign-in first.';
}
