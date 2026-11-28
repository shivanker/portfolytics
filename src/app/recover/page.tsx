import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/security/auth";
import { AuthPage } from "@/components/auth/AuthPage";
import { RecoverForm } from "@/components/auth/RecoverForm";

export const dynamic = "force-dynamic";

export default async function RecoverPage() {
  const user = await getCurrentUser();
  if (user) redirect("/");
  return (
    <AuthPage
      title="Recover your account"
      intro={
        <p>
          Your recovery code unlocks your encrypted data so you can set a new password. You will get a new recovery code, and the old one stops
          working. Without the code there is no way to reset the password: we cannot read your data while you are signed out.
        </p>
      }
      footer={
        <p>
          Remembered it?{" "}
          <Link className="font-medium text-teal underline" href="/login">
            Sign in
          </Link>
        </p>
      }
    >
      <RecoverForm />
    </AuthPage>
  );
}
