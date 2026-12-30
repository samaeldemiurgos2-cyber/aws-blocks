# Running cdk-nag and other compliance checks on an AWS CDK Blocks app

An AWS CDK Blocks app is a normal CDK app, so [cdk-nag](https://github.com/cdklabs/cdk-nag) and other CDK checks work on it. This guide covers what is specific to CDK Blocks, with cdk-nag 3.x. For rule packs, reports and granular acknowledgments, see the cdk-nag docs.

## Register the check

Run `npm install --save-dev cdk-nag` at the app root. Then register the rule pack on the app at the end of `cdk-blocks/index.cdk.ts`, after `BlocksStack.create` and `Hosting`:

```ts
import { AwsSolutionsChecks } from 'cdk-nag';

// ...the scaffolded app, BlocksStack.create and Hosting

cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
```

It runs on every synth, so an error finding stops `npm run deploy` and `npm run sandbox:deploy` before they change your account. To check without deploying, run `npx cdk synth` from the app root, and add `--context sandboxMode=true` for the sandbox shape.

## What it sees

CDK Blocks adds some resources during synthesis, after `index.cdk.ts` has run. An example is `ApiFrontDoor`, the CloudFront distribution of `apiFrontDoor: 'cloudfront'`. cdk-nag checks these too. So does a CDK Aspect of your own that you add with `cdk.Aspects.of(app)`.

A tool that reads CloudFormation templates finds them in `cdk.out/*.template.json` (production) and `.cdk-blocks-sandbox/cdk.out/*.template.json` (sandbox).

## Acknowledge a finding

Check that a finding doesn't apply to your app before you acknowledge it. For example, `AwsSolutions-APIG4` reports API Gateway methods without an authorizer. CDK Blocks checks callers in your code instead, but the methods of a plain `ApiNamespace` are public unless they call `auth.requireAuth(context)` or `auth.requireRole(context, role)`. Go through every API method and `RawRoute` first, then write down what you found:

```ts
cdk.Validations.of(blocksStack).acknowledge({
  id: 'AwsSolutions-APIG4',
  reason: '<which methods check the caller, which are public, and why>',
});
```

Acknowledge a finding on the construct that owns the resource where you can. `ApiFrontDoor` doesn't exist yet when `index.cdk.ts` runs, so acknowledge its findings on `blocksStack`.
