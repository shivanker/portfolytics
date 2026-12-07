import { AuthPage } from "@/components/auth/AuthPage";
import { USER_MOVED_MESSAGE } from "@/lib/security/move-lock";

/**
 * What every page shows a signed-in user who has moved to the new version, in place of the page
 * (docs/simplification/IMPLEMENTATION.md R2; the root layout renders it). This release no longer
 * changes their records: it offers their data as of the move and signing out, nothing else.
 */
export function MovedPage({ movedAt }: { movedAt: Date }) {
  return (
    <AuthPage
      title="Portfolytics has moved on"
      intro={<p>{USER_MOVED_MESSAGE}</p>}
      footer={<p>Your records here are as of your move on {movedAt.toISOString().slice(0, 10)}; later changes are in the new version.</p>}
    >
      <div className="mt-6 flex flex-col gap-3">
        <a className="focus-ring inline-block rounded bg-ink px-4 py-2 text-center font-medium text-white" href="/api/export">
          Download your data
        </a>
        <form action="/api/auth/logout" method="post">
          <button className="btn w-full" type="submit">
            Sign out
          </button>
        </form>
      </div>
    </AuthPage>
  );
}
