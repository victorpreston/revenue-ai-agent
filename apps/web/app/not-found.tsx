import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex flex-col items-start gap-3 p-6">
      <h1 className="text-2xl font-bold tracking-tight text-foreground">Page not found</h1>
      <p className="text-sm text-muted-foreground">That page does not exist in RevAgent.</p>
      <Link href="/dashboard" className="text-sm font-semibold text-primary hover:underline">
        Go to the dashboard
      </Link>
    </div>
  );
}
