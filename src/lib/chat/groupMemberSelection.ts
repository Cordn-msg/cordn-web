export type GroupMemberOption = {
	pubkey: string;
	description: string;
};

/**
 * Keep selected people visible after a new search replaces the result list.
 * A selected option is remembered even when its coordinator result is gone.
 */
export function retainSelectedMemberOptions(
	baseOptions: readonly GroupMemberOption[],
	selectedPubkeys: readonly string[],
	retained: Readonly<Record<string, GroupMemberOption>>
): Record<string, GroupMemberOption> {
	const available = new Map(baseOptions.map((option) => [option.pubkey, option]));
	const next: Record<string, GroupMemberOption> = {};
	for (const pubkey of selectedPubkeys) {
		const option = available.get(pubkey) ?? retained[pubkey];
		if (option) next[pubkey] = option;
	}
	return next;
}

/** Merge remembered selections into the picker options so their chips stay visible. */
export function mergeMemberOptions(
	baseOptions: readonly GroupMemberOption[],
	retained: Readonly<Record<string, GroupMemberOption>>
): GroupMemberOption[] {
	return Array.from(
		new Map(
			[...baseOptions, ...Object.values(retained)].map((option) => [option.pubkey, option])
		).values()
	);
}
