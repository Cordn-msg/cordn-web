/** Shown on a bubble whose send can never succeed because this account left/was removed from the group. */
export const REMOVED_FROM_GROUP_SEND_DETAIL = 'Not sent · You can no longer post in this group.';

export function isPermanentSendFailureDetail(detail: string | undefined): boolean {
	return detail === REMOVED_FROM_GROUP_SEND_DETAIL;
}
