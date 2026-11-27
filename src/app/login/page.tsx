import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/security/auth";
import { LoginForm } from "@/components/LoginForm";

export default async function LoginPage() {
  const user = await getCurrentUser();
  if (user) redirect("/");

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-6">
      <section className="w-full max-w-md rounded-lg border border-line bg-panel p-8 shadow-sm">
        <h1 className="text-2xl font-semibold text-ink">Sign in to Portfolytics</h1>
        <p className="mt-2 text-sm text-slate-600">
          Use the bootstrap user from your `.env` for the first login.
        </p>
        <LoginForm />
      </section>
    </main>
  );
}
