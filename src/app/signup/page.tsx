import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/security/auth";
import { signUpPolicy } from "@/lib/security/config";
import { AuthPage, EncryptionNote } from "@/components/auth/AuthPage";
import { SignUpForm } from "@/components/auth/SignUpForm";

export const dynamic = "force-dynamic";

export default async function SignUpPage() {
  const user = await getCurrentUser();
  if (user) redirect("/");
  const policy = signUpPolicy();
  const footer = (
    <p>
      Already have an account?{" "}
      <Link className="font-medium text-teal underline" href="/login">
        Sign in
      </Link>
    </p>
  );

  if (policy.mode === "closed") {
    return (
      <AuthPage title="Sign-up is closed" footer={footer}>
        <p className="mt-4 text-sm text-muted">New accounts are not being accepted right now.</p>
      </AuthPage>
    );
  }

  return (
    <AuthPage title="Create your account" intro={<EncryptionNote />} footer={footer}>
      <SignUpForm needsInvite={policy.mode === "invite"} />
    </AuthPage>
  );
}
