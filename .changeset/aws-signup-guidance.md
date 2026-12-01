---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
'@aws-cdk-blocks/create-blocks-app': patch
---

`npm run sandbox` and `npm run deploy` now print `aws signup --profile <name>` for a user with no AWS credentials, when the installed AWS CLI has that command (version 2.41.0 or later). `aws signup` opens the AWS sign-up page, saves credentials for the new project to the profile, and sets the profile Region to the Region of that project. With an earlier AWS CLI, or none, the commands print the sign-up page as before. The line also appears in the warning that the commands print when no Region is set and no credentials are configured, which is the state of a new machine; before, that warning had no sign-up guidance. The commands only print the command and never run it. Profiles that already have credentials (`aws login`, IAM Identity Center, access keys, `credential_process`) get the same guidance as before, and the destroy commands are unchanged. The `AGENTS.md` of new apps tells agents to ask the user before they run `aws signup`.
