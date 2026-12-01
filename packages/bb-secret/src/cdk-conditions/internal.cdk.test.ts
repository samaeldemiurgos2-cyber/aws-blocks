// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * CDK tests for `frameworkKey()` (`@aws-cdk-blocks/bb-secret/internal`).
 *
 * Run with `--conditions=cdk` (see the package `test` script) so the nested
 * `AppSetting` resolves to its CDK construct, as it does in a customer's
 * `cdk synth`. Without the condition it would resolve to the mock and emit no
 * CloudFormation.
 */
import assert from 'node:assert';
import { test } from 'node:test';
import { AppSetting } from '@aws-cdk-blocks/bb-app-setting';
import {
	type BlocksDefaults,
	BlocksPresets,
	DEFAULT_NODE_RUNTIME,
	finalizeConfigRegistry,
	getRegisteredConfigValue,
	Scope,
} from '@aws-cdk-blocks/core/cdk';
import type { ComputeBase } from '@aws-cdk-blocks/core/cdk/internal';
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import type { Construct } from 'constructs';
import { Secret } from '../index.cdk.js';
import { frameworkKey, SSM_SECRETS_STORE_WARNING_ID } from '../internal.cdk.js';
import { secretArnConfigKey } from '../internal-shared.js';

class StubBlocksStack extends cdk.Stack {
	public readonly handler: cdk.aws_lambda.Function;
	public readonly executionRole: cdk.aws_iam.IRole;
	public readonly id: string;
	public defaults: BlocksDefaults;
	constructor(scope: Construct, id: string, defaults: BlocksDefaults) {
		super(scope, id);
		this.id = id;
		this.defaults = defaults;
		(globalThis as unknown as { CURRENT_BLOCKS_STACK: unknown }).CURRENT_BLOCKS_STACK = this;
		this.executionRole = new cdk.aws_iam.Role(this, 'BlocksRole', {
			assumedBy: new cdk.aws_iam.ServicePrincipal('lambda.amazonaws.com'),
		});
		this.handler = new cdk.aws_lambda.Function(this, 'StubHandler', {
			runtime: DEFAULT_NODE_RUNTIME,
			handler: 'index.handler',
			code: cdk.aws_lambda.Code.fromInline('exports.handler = async () => {};'),
			role: this.executionRole,
		});
	}
}

function setup(
	defaults: BlocksDefaults,
	context: Record<string, string> = {},
): { stack: StubBlocksStack; parent: Scope } {
	const app = new cdk.App({ context });
	const stack = new StubBlocksStack(app, 'TestStack', defaults);
	const parent = new Scope('app');
	return { stack, parent };
}

const SANDBOX_CONTEXT = { sandboxMode: 'true' };

/** Every IAM statement attached to the stack's policies. */
function allStatements(template: Template): { Action: string | string[]; Resource: unknown }[] {
	const policies = template.findResources('AWS::IAM::Policy');
	return Object.values(policies).flatMap(
		(p) =>
			(p as { Properties: { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } })
				.Properties.PolicyDocument.Statement,
	);
}

/** IAM-policy statements that include a `kms:` action. */
function kmsStatements(template: Template): Record<string, unknown>[] {
	return allStatements(template).filter((s) => actionsOf([s]).some((a) => a.startsWith('kms:'))) as Record<
		string,
		unknown
	>[];
}

/** Key-policy statements whose principal is the stack's execution role. */
function roleKeyPolicyStatements(stack: StubBlocksStack, template: Template): Record<string, unknown>[] {
	const rolePrincipal = { AWS: roleArn(stack) };
	return Object.values(template.findResources('AWS::KMS::Key'))
		.flatMap(
			(k) =>
				(k as { Properties: { KeyPolicy: { Statement: Record<string, unknown>[] } } }).Properties.KeyPolicy
					.Statement,
		)
		.filter((s) => JSON.stringify(s.Principal) === JSON.stringify(rolePrincipal));
}

function roleArn(stack: StubBlocksStack): unknown {
	return { 'Fn::GetAtt': [stack.getLogicalId(stack.executionRole.node.defaultChild as cdk.CfnElement), 'Arn'] };
}

/** `kms:ViaService` for Secrets Manager in the stack's region, as CDK renders it. */
const VIA_SECRETS_MANAGER = {
	StringEquals: {
		'kms:ViaService': { 'Fn::Join': ['', ['secretsmanager.', { Ref: 'AWS::Region' }, '.amazonaws.com']] },
	},
};

/** The statement a framework key adds to the role's policy for its secret's key. */
function expectedFrameworkDecrypt(keyArn: unknown, condition: unknown = VIA_SECRETS_MANAGER): Record<string, unknown> {
	return { Effect: 'Allow', Action: 'kms:Decrypt', Resource: keyArn, Condition: condition };
}

function actionsOf(statements: { Action: string | string[] }[]): string[] {
	return statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
}

// ── Secrets Manager mode (production preset) ────────────────────────────────

test('production preset: one Secrets Manager secret with a generated value, no Name, DeletionPolicy Delete', () => {
	const { stack, parent } = setup(BlocksPresets.production);
	frameworkKey(parent, 'signing-key');
	const template = Template.fromStack(stack);

	template.resourceCountIs('AWS::SecretsManager::Secret', 1);
	template.hasResource('AWS::SecretsManager::Secret', {
		DeletionPolicy: 'Delete',
		UpdateReplacePolicy: 'Delete',
		Properties: {
			GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true },
		},
	});
	const [secret] = Object.values(template.findResources('AWS::SecretsManager::Secret')) as {
		Properties: Record<string, unknown>;
	}[];
	assert.strictEqual(secret.Properties.Name, undefined, 'CloudFormation must generate the name');
	assert.strictEqual(secret.Properties.SecretString, undefined);
});

test('production preset: no SSM SecureString, no secret-init custom resource', () => {
	const { stack, parent } = setup(BlocksPresets.production);
	frameworkKey(parent, 'signing-key');
	const template = Template.fromStack(stack);
	template.resourceCountIs('AWS::CloudFormation::CustomResource', 0);
	template.resourceCountIs('AWS::SSM::Parameter', 0);
	assert.strictEqual(stack.node.tryFindChild('BlocksSecretInitFn'), undefined);
});

test('production preset: the app role gets only GetSecretValue on the key', () => {
	const { stack, parent } = setup(BlocksPresets.production);
	frameworkKey(parent, 'signing-key');
	const actions = actionsOf(allStatements(Template.fromStack(stack)));
	assert.deepStrictEqual(actions, ['secretsmanager:GetSecretValue']);
});

/**
 * A property injector that gives every `secretsmanager.Secret` without an
 * `encryptionKey` a customer-managed key, the way an organization-wide CDK
 * blueprint can. `bb-secret` never sets the key itself. `makeKey` decides
 * where the key comes from: defined next to the secret, imported by ARN, or
 * defined in another stack.
 */
class SecretCmkInjector implements cdk.IPropertyInjector {
	readonly constructUniqueId = cdk.aws_secretsmanager.Secret.PROPERTY_INJECTION_ID;
	constructor(
		private readonly makeKey: (context: cdk.InjectionContext) => cdk.aws_kms.IKey = (context) =>
			new cdk.aws_kms.Key(context.scope, `${context.id}-cmk`),
	) {}
	inject(
		originalProps: cdk.aws_secretsmanager.SecretProps,
		context: cdk.InjectionContext,
	): cdk.aws_secretsmanager.SecretProps {
		if (originalProps.encryptionKey) return originalProps;
		return { ...originalProps, encryptionKey: this.makeKey(context) };
	}
}

/** Assert the framework key adds exactly `expected` for KMS, and nothing else. */
function assertFrameworkKeyKmsGrant(stack: StubBlocksStack, expected: Record<string, unknown>): void {
	const template = Template.fromStack(stack);
	assert.deepStrictEqual(kmsStatements(template), [expected], 'the app role must get kms:Decrypt on the secret key');
	// The grant lives on the role's policy only, never on the key policy.
	assert.deepStrictEqual(roleKeyPolicyStatements(stack, template), []);
	// Still no DescribeSecret or ListSecretVersionIds for the framework key.
	assert.deepStrictEqual(
		actionsOf(allStatements(template)).filter((a) => a.startsWith('secretsmanager:')),
		['secretsmanager:GetSecretValue'],
	);
}

test('production preset: a customer-managed key in the same stack is decryptable by the app role', () => {
	const app = new cdk.App({ propertyInjectors: [new SecretCmkInjector()] });
	const stack = new StubBlocksStack(app, 'TestStack', BlocksPresets.production);
	frameworkKey(new Scope('app'), 'signing-key');
	const template = Template.fromStack(stack);
	template.resourceCountIs('AWS::KMS::Key', 1);
	const [keyLogicalId] = Object.keys(template.findResources('AWS::KMS::Key'));
	assertFrameworkKeyKmsGrant(stack, expectedFrameworkDecrypt({ 'Fn::GetAtt': [keyLogicalId, 'Arn'] }));
});

test('production preset: an imported customer-managed key (Key.fromKeyArn) is decryptable by the app role', () => {
	const keyArn = 'arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab';
	const app = new cdk.App({
		propertyInjectors: [
			new SecretCmkInjector((context) => cdk.aws_kms.Key.fromKeyArn(context.scope, `${context.id}-cmk`, keyArn)),
		],
	});
	const stack = new StubBlocksStack(app, 'TestStack', BlocksPresets.production);
	frameworkKey(new Scope('app'), 'signing-key');
	assertFrameworkKeyKmsGrant(stack, expectedFrameworkDecrypt(keyArn));
});

test('production preset: a customer-managed key in another stack is decryptable without a dependency cycle', () => {
	const app = new cdk.App();
	const keyStack = new cdk.Stack(app, 'KeyStack');
	const sharedKey = new cdk.aws_kms.Key(keyStack, 'SharedKey');
	cdk.PropertyInjectors.of(app).add(new SecretCmkInjector(() => sharedKey));
	const stack = new StubBlocksStack(app, 'TestStack', BlocksPresets.production);
	frameworkKey(new Scope('app'), 'signing-key');
	// A key-policy grant here would make KeyStack reference the role in TestStack
	// while TestStack references the key: CDK fails synth with a DependencyCycle.
	assert.doesNotThrow(() => app.synth());
	const [statement] = kmsStatements(Template.fromStack(stack));
	assert.deepStrictEqual(Object.keys(statement.Resource as object), ['Fn::ImportValue']);
	assertFrameworkKeyKmsGrant(stack, expectedFrameworkDecrypt(statement.Resource));
});

test('a customer Secret with a key set from outside bb-secret is decryptable by the app role', () => {
	const app = new cdk.App({ propertyInjectors: [new SecretCmkInjector()] });
	const stack = new StubBlocksStack(app, 'TestStack', BlocksPresets.production);
	new Secret(new Scope('app'), 'stripe-key');
	// The public path goes through `Secret.grantRead`, which CDK writes to the
	// in-stack key's policy: decrypt only, for the role, through Secrets Manager.
	assert.deepStrictEqual(roleKeyPolicyStatements(stack, Template.fromStack(stack)), [
		{
			Effect: 'Allow',
			Action: 'kms:Decrypt',
			Principal: { AWS: roleArn(stack) },
			Resource: '*',
			Condition: VIA_SECRETS_MANAGER,
		},
	]);
});

test('production preset: no environment variable is added to the compute (the ARN travels in config only)', () => {
	const { stack, parent } = setup(BlocksPresets.production);
	frameworkKey(parent, 'signing-key');
	// What BlocksStack.create() does once the backend module is loaded.
	finalizeConfigRegistry(stack, stack.executionRole, [
		{ setEnv: (k: string, v: string) => stack.handler.addEnvironment(k, v) } as unknown as ComputeBase,
	]);
	const fns = Object.values(Template.fromStack(stack).findResources('AWS::Lambda::Function')) as {
		Properties: { Environment?: { Variables?: Record<string, unknown> } };
	}[];
	const computes = fns.filter((fn) => 'BLOCKS_CONFIG_BUCKET' in (fn.Properties.Environment?.Variables ?? {}));
	assert.strictEqual(computes.length, 1);
	assert.deepStrictEqual(Object.keys(computes[0].Properties.Environment?.Variables ?? {}).sort(), [
		'BLOCKS_CONFIG_BUCKET',
		'BLOCKS_CONFIG_KEY',
	]);
});

test('a plain options object cannot switch a customer Secret into framework key mode', () => {
	const { stack, parent } = setup(BlocksPresets.production);
	// Built in a variable, so TypeScript's excess property check does not apply,
	// exactly what a customer (or JavaScript caller) could pass.
	const opts = {
		name: 'customer-key',
		generatedName: true,
		generatedValue: { passwordLength: 4, excludePunctuation: true },
		frameworkKey: true,
	};
	new Secret(parent, 'customer', opts);
	const template = Template.fromStack(stack);
	template.hasResource('AWS::SecretsManager::Secret', {
		DeletionPolicy: 'Retain',
		Properties: Match.objectLike({ Name: 'customer-key' }),
	});
	const [secret] = Object.values(template.findResources('AWS::SecretsManager::Secret')) as {
		Properties: Record<string, unknown>;
	}[];
	assert.strictEqual(secret.Properties.GenerateSecretString, undefined);
	assert.ok(actionsOf(allStatements(template)).includes('secretsmanager:ListSecretVersionIds'), 'public grant kept');
});

test('production preset: the secret ARN is registered under the key the runtime reads', () => {
	const { parent } = setup(BlocksPresets.production);
	frameworkKey(parent, 'signing-key');
	const key = secretArnConfigKey('TestStack-app-signing-key');
	assert.notStrictEqual(getRegisteredConfigValue(parent, key), undefined, `config key ${key} not registered`);
});

test('a customer Secret next to a framework key keeps its public defaults (fixed name, empty, RETAIN)', () => {
	const { stack, parent } = setup(BlocksPresets.production);
	frameworkKey(parent, 'signing-key');
	new Secret(parent, 'stripe-key');
	const template = Template.fromStack(stack);
	template.resourceCountIs('AWS::SecretsManager::Secret', 2);
	template.hasResource('AWS::SecretsManager::Secret', {
		DeletionPolicy: 'Retain',
		Properties: Match.objectLike({ Name: 'TestStack-app-stripe-key' }),
	});
	const customer = Object.values(template.findResources('AWS::SecretsManager::Secret')).find(
		(r) => (r as { Properties: { Name?: string } }).Properties.Name === 'TestStack-app-stripe-key',
	) as { Properties: Record<string, unknown> };
	assert.strictEqual(customer.Properties.GenerateSecretString, undefined);
});

test('no warning in Secrets Manager mode', () => {
	const { stack, parent } = setup(BlocksPresets.production);
	frameworkKey(parent, 'signing-key');
	Annotations.fromStack(stack).hasNoWarning('*', Match.stringLikeRegexp(SSM_SECRETS_STORE_WARNING_ID));
});

// ── SSM mode (sandbox preset) ───────────────────────────────────────────────

test("sandbox preset: template is identical to today's AppSetting({ secret: true })", () => {
	const viaHelper = setup(BlocksPresets.sandbox, SANDBOX_CONTEXT);
	frameworkKey(viaHelper.parent, 'signing-key');
	const helperTemplate = Template.fromStack(viaHelper.stack).toJSON();

	const direct = setup(BlocksPresets.sandbox, SANDBOX_CONTEXT);
	new AppSetting(direct.parent, 'signing-key', { secret: true });
	const directTemplate = Template.fromStack(direct.stack).toJSON();

	assert.deepStrictEqual(helperTemplate, directTemplate);
	// And it really is the SSM path: the secret-init custom resource, no Secrets Manager secret.
	Template.fromStack(viaHelper.stack).resourceCountIs('AWS::SecretsManager::Secret', 0);
	Template.fromStack(viaHelper.stack).resourceCountIs('AWS::CloudFormation::CustomResource', 1);
	Template.fromStack(viaHelper.stack).hasResourceProperties('AWS::CloudFormation::CustomResource', {
		Parameters: [{ name: '/TestStack-app-signing-key' }],
	});
});

test('sandbox preset: identical config registration to AppSetting (BLOCKS_SSM_PARAM_*)', () => {
	const { parent } = setup(BlocksPresets.sandbox, SANDBOX_CONTEXT);
	frameworkKey(parent, 'signing-key');
	assert.strictEqual(getRegisteredConfigValue(parent, 'BLOCKS_SSM_PARAM_SIGNING_KEY'), '/TestStack-app-signing-key');
	assert.strictEqual(getRegisteredConfigValue(parent, secretArnConfigKey('TestStack-app-signing-key')), undefined);
});

test('sandbox preset with sandboxMode=true: no warning', () => {
	const { stack, parent } = setup(BlocksPresets.sandbox, SANDBOX_CONTEXT);
	frameworkKey(parent, 'signing-key');
	Annotations.fromStack(stack).hasNoWarning('*', Match.stringLikeRegexp(SSM_SECRETS_STORE_WARNING_ID));
});

// ── Production-like warning ─────────────────────────────────────────────────

const warningCases: { name: string; defaults: BlocksDefaults; context: Record<string, string> }[] = [
	{ name: 'sandboxMode context missing', defaults: BlocksPresets.sandbox, context: {} },
	{ name: "sandboxMode context is 'false'", defaults: BlocksPresets.sandbox, context: { sandboxMode: 'false' } },
	{
		name: 'removalPolicy is RETAIN',
		defaults: { ...BlocksPresets.sandbox, removalPolicy: cdk.RemovalPolicy.RETAIN },
		context: SANDBOX_CONTEXT,
	},
	{
		name: 'deletionProtection is on',
		defaults: { ...BlocksPresets.sandbox, deletionProtection: true },
		context: SANDBOX_CONTEXT,
	},
	{
		name: "production preset overridden to 'ssm'",
		defaults: { ...BlocksPresets.production, secretsStore: 'ssm' },
		context: {},
	},
];

for (const c of warningCases) {
	test(`warning fires when secretsStore is 'ssm' and ${c.name}`, () => {
		const { stack, parent } = setup(c.defaults, c.context);
		frameworkKey(parent, 'signing-key');
		Annotations.fromStack(stack).hasWarning(
			'*',
			Match.stringLikeRegexp(`secretsStore is 'ssm'.*\\[ack: ${SSM_SECRETS_STORE_WARNING_ID}\\]`),
		);
	});
}

test('the warning can be acknowledged on the stack before any block exists', () => {
	// The usual customer pattern: acknowledge right after BlocksStack.create(),
	// before the backend's blocks are constructed.
	const { stack, parent } = setup({ ...BlocksPresets.production, secretsStore: 'ssm' });
	cdk.Annotations.of(stack).acknowledgeWarning(SSM_SECRETS_STORE_WARNING_ID);
	frameworkKey(parent, 'signing-key');
	Annotations.fromStack(stack).hasNoWarning('*', Match.stringLikeRegexp(SSM_SECRETS_STORE_WARNING_ID));
});

test('the warning can be acknowledged on the stack after the key is created', () => {
	const { stack, parent } = setup({ ...BlocksPresets.production, secretsStore: 'ssm' });
	frameworkKey(parent, 'signing-key');
	cdk.Annotations.of(stack).acknowledgeWarning(SSM_SECRETS_STORE_WARNING_ID);
	Annotations.fromStack(stack).hasNoWarning('*', Match.stringLikeRegexp(SSM_SECRETS_STORE_WARNING_ID));
});

// ── Misc ────────────────────────────────────────────────────────────────────

test('an unknown secretsStore value fails synth', () => {
	const bad = { ...BlocksPresets.production, secretsStore: 'secretsmanager' } as unknown as BlocksDefaults;
	const { parent } = setup(bad);
	assert.throws(() => frameworkKey(parent, 'signing-key'), /Invalid defaults\.secretsStore 'secretsmanager'/);
});

test('get() throws during synth', () => {
	const { parent } = setup(BlocksPresets.production);
	const key = frameworkKey(parent, 'signing-key');
	assert.throws(() => key.get(), /frameworkKey\.get\(\) cannot be called during CDK synth/);
});
