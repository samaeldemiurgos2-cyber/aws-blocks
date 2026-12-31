// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The local (mock) admin surface behind `auth.admin` — a port of
 * `AuthCognito`'s mock admin, over the same persisted store as the rest of the
 * mock engine, so an admin change is visible to the very next `signIn` /
 * `requireRole` on this instance.
 *
 * Inside the trust boundary: an unknown user is `UserNotFoundException`, an
 * unknown group `ResourceNotFoundException` (`GroupNotFound`); no enumeration
 * masking applies. `AuthBase` applies the `admin` / `admin.actions` gates.
 *
 * Mock-only.
 *
 * @internal
 */

import { AuthErrors } from '../errors.js';
import type { AdminUserFilter } from '../types.js';
import { enforcePasswordLength } from './cognito-input-constraints.js';
import { type MockStore, type MockUserRecord, serviceError } from './native-mock-store.js';
import type { NativeAdminEngine, NativeAdminUser } from './types.js';

/**
 * The Cognito `UserStatus` a stored user would have: `RESET_REQUIRED` after an
 * admin password reset, `FORCE_CHANGE_PASSWORD` for an admin-created or
 * temporary password, `UNCONFIRMED` until sign-up is confirmed, else
 * `CONFIRMED`. (`EXTERNAL_PROVIDER` users never live in the local pool:
 * hosted-UI federation needs a deployed pool.)
 */
function userStatusOf(user: MockUserRecord): string {
	if (user.passwordResetRequired) return 'RESET_REQUIRED';
	if (user.forcePasswordChange) return 'FORCE_CHANGE_PASSWORD';
	return user.confirmed ? 'CONFIRMED' : 'UNCONFIRMED';
}

/**
 * Apply a `scan` filter in memory, mirroring Cognito's `ListUsers` `Filter`:
 * `status` is the account's `Enabled` / `Disabled` (case-sensitive),
 * `cognito:user_status` its `UserStatus` (case-insensitive), `username` and
 * `sub` the user's own, anything else a stored attribute. The filter was
 * validated by `assertAdminUserFilter`.
 */
function matchesFilter(user: NativeAdminUser, record: MockUserRecord, filter: AdminUserFilter | undefined): boolean {
	if (!filter) return true;
	if (filter.attribute === 'cognito:user_status') {
		const status = userStatusOf(record).toLowerCase();
		const value = filter.value.toLowerCase();
		return filter.match === 'startsWith' ? status.startsWith(value) : status === value;
	}
	const candidate =
		filter.attribute === 'username'
			? user.username
			: filter.attribute === 'status'
				? user.enabled
					? 'Enabled'
					: 'Disabled'
				: filter.attribute === 'sub'
					? user.userSub
					: user.attributes[filter.attribute];
	if (candidate === undefined) return false;
	return filter.match === 'startsWith' ? candidate.startsWith(filter.value) : candidate === filter.value;
}

/**
 * Build the mock admin engine over `store`. `newUser` derives a new user's
 * Cognito username, `sub` and attributes from the `Username` the caller passed
 * (`signInWith` decides: a generated username on email / phone-only pools —
 * see `MockNativeEngine.newUser`). Every other `username` argument is resolved
 * the way Cognito resolves `Username` ({@link MockStore.resolve}): the
 * username, or a sign-in email / phone.
 *
 * @internal
 */
export function mockAdminEngine(
	store: MockStore,
	newUser: (
		login: string,
		attributes: Record<string, string>,
		existsMessage: string,
	) => { username: string; userSub: string; attributes: Record<string, string> },
	/** Refuse what `AdminUpdateUserAttributes` would: the pool's schema, and an alias another user holds. */
	checkUpdate: (username: string, user: MockUserRecord, attributes: Record<string, string>) => void,
): NativeAdminEngine {
	/** The stored username a caller's `Username` names, or `UserNotFoundException`. */
	const usernameOf = (login: string): string => store.requireResolved(login).username;

	const toAdminUser = (username: string, user: MockUserRecord): NativeAdminUser => ({
		username,
		userSub: user.userSub,
		enabled: !user.disabled,
		attributes: { sub: user.userSub, ...user.attributes },
		groups: store.groupsOf(username),
	});

	return {
		async addUserToGroup(login, group) {
			const username = usernameOf(login);
			const members = store.requireGroup(group);
			if (!members.includes(username)) members.push(username);
			store.flush();
		},
		async removeUserFromGroup(login, group) {
			const username = usernameOf(login);
			const members = store.requireGroup(group);
			store.state.groups[group] = members.filter((u) => u !== username);
			store.flush();
		},
		async listUsersInGroup(group) {
			const members = store.requireGroup(group);
			const users: NativeAdminUser[] = [];
			for (const username of members) {
				const user = store.user(username);
				if (user) users.push(toAdminUser(username, user));
			}
			return { users };
		},
		async createUser(login, init) {
			if (init.messageAction === 'RESEND') {
				// No invitation is sent locally; the checks are Cognito's, and so is the
				// outcome: the user gets a new temporary password (the given one, else a
				// generated one) and stays in FORCE_CHANGE_PASSWORD.
				if (init.temporaryPassword !== undefined) {
					store.enforcePasswordFormat(init.temporaryPassword);
					enforcePasswordLength(init.temporaryPassword, 'temporaryPassword');
				}
				const { username, user } = store.requireResolved(login);
				if (!user.forcePasswordChange) {
					throw serviceError(
						AuthErrors.UnsupportedUserState,
						'Resend invitation is only allowed for users in FORCE_CHANGE_PASSWORD status.',
					);
				}
				const password = init.temporaryPassword ?? store.generateTemporaryPassword();
				store.enforcePasswordPolicy(password);
				user.password = password;
				store.flush();
				// As on AWS, the answer names no groups: `AdminCreateUser` does not read them.
				const { groups: _groups, ...existing } = toAdminUser(username, user);
				return existing;
			}
			// Cognito validates `TemporaryPassword` before the username.
			if (init.temporaryPassword !== undefined) {
				store.enforcePasswordFormat(init.temporaryPassword);
				enforcePasswordLength(init.temporaryPassword, 'temporaryPassword');
			}
			const { username, userSub, attributes } = newUser(
				login,
				{ ...init.attributes },
				'User account already exists',
			);
			const password = init.temporaryPassword ?? store.generateTemporaryPassword();
			store.enforcePasswordPolicy(password);
			const record: MockUserRecord = {
				userSub,
				password,
				confirmed: true,
				disabled: false,
				attributes,
				mfaPreference: { enabled: [] },
				totpVerified: false,
				devices: {},
				// Cognito's FORCE_CHANGE_PASSWORD: the first sign-in must set a new password.
				forcePasswordChange: true,
			};
			store.addUser(username, record);
			return toAdminUser(username, record);
		},
		async updateUserAttributes(login, attributes) {
			const { username, user } = store.requireResolved(login);
			checkUpdate(username, user, attributes);
			for (const [name, value] of Object.entries(attributes)) {
				// As Cognito: a changed email / phone is unverified unless this write
				// marks it verified. (No verification code is sent locally.)
				const contact = name === 'email' || name === 'phone_number';
				if (contact && user.attributes[name] !== value && attributes[`${name}_verified`] === undefined) {
					user.attributes[`${name}_verified`] = 'false';
				}
				user.attributes[name] = value;
			}
			store.flush();
		},
		async deleteUser(login) {
			store.deleteUser(usernameOf(login));
		},
		async disableUser(login) {
			store.requireResolved(login).user.disabled = true;
			store.flush();
		},
		async enableUser(login) {
			store.requireResolved(login).user.disabled = false;
			store.flush();
		},
		async resetUserPassword(login) {
			// Cognito's RESET_REQUIRED: sign-in fails with PasswordResetRequired
			// until the user completes the forgot-password flow.
			store.requireResolved(login).user.passwordResetRequired = true;
			store.flush();
		},
		async setUserPassword(login, password, options) {
			// Cognito validates `Password` before it looks the user up.
			store.enforcePasswordFormat(password);
			enforcePasswordLength(password);
			const { user } = store.requireResolved(login);
			store.enforcePasswordPolicy(password);
			user.password = password;
			delete user.passwordResetRequired;
			if (options.permanent) delete user.forcePasswordChange;
			else user.forcePasswordChange = true;
			store.flush();
		},
		async getUser(login) {
			const found = store.resolve(login);
			return found ? toAdminUser(found.username, found.user) : null;
		},
		async listUsers(options) {
			const users: NativeAdminUser[] = [];
			for (const [username, user] of Object.entries(store.state.users)) {
				const adminUser = toAdminUser(username, user);
				if (matchesFilter(adminUser, user, options.filter)) users.push(adminUser);
			}
			return { users };
		},
		async globalSignOut(login) {
			const { user } = store.requireResolved(login);
			user.tokenRevision = (user.tokenRevision ?? 0) + 1;
			store.flush();
		},
		async deleteSoftwareToken(login) {
			const { user } = store.requireResolved(login);
			// Cognito drops the software token and with it TOTP as an MFA factor; the
			// next sign-in is not challenged for it, and `setUpTotp` starts afresh.
			// A user with no token is left as is (idempotent, as on AWS).
			delete user.totpSharedSecret;
			delete user.totpPendingSecret;
			user.totpVerified = false;
			const enabled = user.mfaPreference.enabled.filter((f) => f !== 'TOTP');
			const preferred = user.mfaPreference.preferred === 'TOTP' ? undefined : user.mfaPreference.preferred;
			user.mfaPreference = { enabled, ...(preferred !== undefined ? { preferred } : {}) };
			store.flush();
		},
	};
}
