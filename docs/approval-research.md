# Approval research

Before a site admin is asked to approve a new channel or church, an agent looks
it up on the web and writes a short report. It only advises: it can't approve,
reject, or contact anyone.

## Flow

1. The creation forms collect a website, social links and private notes for
   reviewers. All are optional, and the form says they speed up approval. The
   notes are stored in `approval_request` and shown only to site admins.
2. `createChannel` / `createChurch` start `researchApprovalWorkflow`. Only one
   run per channel or church can be going at a time.
3. `researchApproval` makes the checks we can make ourselves (is the creator's
   verified email at the website's domain, is there already something with a
   similar name) and opens the first few submitted links, then runs the agent (`approval-research/agent.ts`): AI SDK,
   OpenAI's web search, and a `read_page` tool backed by a hosted browser.
4. Jev scores the pages the agent read against our content policy areas, plus
   whether they fit the ministry described (`util/approval-questions.ts`).
5. The admin email goes out with the result. If the research fails or runs too
   long (two tries, an hour at most), it goes out anyway and says so.

Admins see the full report from the file icon on the channel and organization
admin pages, and can run it again there. A re-run sends no email.

## What to trust

Pages and reviewer notes are written by strangers and can try to talk the model
into a good verdict. What limits that:

- The model has no tool that changes anything, and its output is a fixed schema
  shown as text to an admin.
- URLs it never searched or opened are dropped from the report
  (`approval-research/sources.ts`). A finding left without one says "No source".
- Links in the email are disabled and the text is escaped.
- The agent can only open addresses it was given or has come across, exactly as
  it found them, so a page can't have it send private notes to its own server.
  OpenAI's search uses its index, not live pages, for the same reason.
- OpenAI gets the submission, the creator's name and notes, and any phone number
  and addresses, but only the domains of email addresses. Jev gets the name,
  description, links and page text.

Missing information isn't a concern in itself: many small churches have no
website, and many people sign up with a personal address.

## Settings

| Variable                  | Default             | Use                                            |
| ------------------------- | ------------------- | ---------------------------------------------- |
| `BROWSER_PROVIDER`        | `kernel`            | Which hosted browser to use                    |
| `KERNEL_API_KEY`          | none                | Kernel. Without it, the agent only searches    |
| `APPROVAL_RESEARCH_MODEL` | `openai/gpt-6-luna` | The agent's model (must be OpenAI, for search) |

The research runs on its own `research` queue in the background worker, two at a
time per replica, so it can't hold up emails. The settings belong on that worker, next to `OPENAI_API_KEY` and
`TYPESAFE_AI_API_KEY`. Tokens are recorded in `llm_call` as `researchApproval`
and `screenApproval`; OpenAI's fee per search and the browser's time aren't.

## Changing the browser provider

A provider (`packages/temporal/src/browser/provider.ts`) opens a browser and
returns a Chrome DevTools (CDP) URL and a way to stop it. To add one:

1. Copy `browser/kernel.ts` and call the new vendor's API. `close()` must end
   the session, because that ends the billing. Pass the idle timeout too, for
   when a worker dies first.
2. Add it to `PROVIDERS` in `browser/index.ts`.
3. Set `BROWSER_PROVIDER` and its API key.

Nothing else knows which vendor is in use. The CDP URL holds credentials: never
log it.
