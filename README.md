# Personal Job Board

A private job search dashboard for one Windows user. The dashboard and scheduled worker share SQLite. Closing your browser leaves the worker running while your computer is awake.

## Start on Windows

Use Node.js 22.16 or newer in PowerShell. From the project folder run

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

In a second PowerShell window in the same folder run

```powershell
npm.cmd run worker
```

Open [Find jobs](http://127.0.0.1:3000). Stop either process with Ctrl+C and restart it with the same command. For automatic startup, create a Windows Task Scheduler task triggered at your sign-in. Set the program to npm.cmd using its full path from `(Get-Command npm.cmd).Source`, arguments to `run worker` and **Start in** to the checkout folder. Select **Do not start a new instance**.

## Try sample jobs

Before starting either process, set the same separate data folder in both windows. Run the sample command once in the first window.

```powershell
$env:BOARD_HOME = Join-Path $HOME 'job-board-demo'
npm.cmd run sample
```

Close both windows and start in fresh shells to return to your private data. Keep the demo separate from your actual applications.

## Private settings

The default folder is `$HOME\.personal-job-board`. Use an absolute BOARD_HOME outside the repository to change it. Keep this folder private. It holds the database, files and optional local.env with one NAME=value per line. Restart both processes after changing environment settings. Use only on your own computer. The dashboard has no sign-in. Never forward its port.

The app starts in dry-run mode with the mock provider. Public Greenhouse, Lever and Ashby listings support discovery. A listing or job alert does not grant permission to submit. Use the employer form for jobs without a verified connector. Synthetic receipts are test records.

Gmail is optional. Set GMAIL_EXPECTED_EMAIL in local.env. Choose a label and a bounded lookback before connecting. Google grants [read-only access](https://developers.google.com/workspace/gmail/api/auth/scopes) to the mailbox. The label limits what this app processes. Review [OAuth verification requirements](https://support.google.com/cloud/answer/9110914) before changing who can use the app. Google lists [single-user personal use](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) as a possible exception to verification. You may still see a consent warning. Keep mail classification local.

The workflow draws on [AI Job Search](https://github.com/ai-job-search-dev/ai-job-search) for profile review, drafting, evidence checks and outcome history. The local services are independent implementations.

## Connect sources

In Settings, add one employer feed per line, for example `greenhouse:stripe`, `lever:palantir` or `ashby:linear`. See the [feed formats](discovery/README.md). Save your preferences and leave the worker running. Pasted links can include a title, employer and published description. The app does not scrape sites that require sign-in.

For Gemini, put GEMINI_API_KEY in local.env, restart the app and worker, then select Gemini in Settings and set a positive monthly dollar limit. No OpenAI account is required. OpenAI uses OPENAI_API_KEY independently. Read the [provider settings and metering rules](providers/README.md) before enabling paid calls. Configure vendor limits separately.

For Gmail, enable the Gmail API in a Google Cloud project and configure a web OAuth client with the exact redirect URI `http://127.0.0.1:3000/api/gmail/callback`. Add your own account as a test user if the project is in testing. Configure the [worker variables](worker/README.md) in local.env, including a private random 32-byte GMAIL_TOKEN_KEY encoded as 64 hex characters. Keep that key safe. Restart both processes, select a Gmail label in Settings, then connect the designated account. Disconnect in Settings to remove local tokens.

## Verify locally

Run `npm.cmd run check`, `npm.cmd test`, `npm.cmd run build` and `npm.cmd run smoke`. The smoke test uses installed Chrome, port 3189 and a separate temporary folder with synthetic data. It exercises the production app, document downloads and queue recovery. No external account is required.
