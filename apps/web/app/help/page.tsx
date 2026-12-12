import Link from "next/link";

const CARD = "bg-white/65 backdrop-blur-sm dark:bg-white/6 border-[3px] border-white dark:border-white/10 shadow-sm rounded-2xl";

const SECTIONS: { title: string; body: React.ReactNode }[] = [
  {
    title: "What RevAgent does",
    body: (
      <>
        <p>
          RevAgent collects every payment event from Stripe (cards), PayPal and M-Pesa into one ledger and turns it into the numbers a
          subscription business runs on: monthly recurring revenue (MRR), churn, net revenue retention, cohorts and a 90-day forecast.
        </p>
        <p>
          You can ask questions about those numbers in <Link href="/chat">Chat</Link>. The assistant can also propose follow-ups, such
          as retrying a failed card payment or sending an M-Pesa payment prompt. Those wait in <Link href="/approvals">Approvals</Link>{" "}
          until you approve them.
        </p>
      </>
    ),
  },
  {
    title: "Connecting a payment provider",
    body: (
      <ol className="list-decimal pl-5 space-y-1">
        <li>
          Open <Link href="/settings">Settings</Link> and fill in the keys for Stripe, PayPal or M-Pesa. Keys are stored encrypted.
        </li>
        <li>Press Test connection to check the provider accepts them.</li>
        <li>
          Copy the webhook URL shown under the provider into that provider&apos;s dashboard, so RevAgent hears about every payment,
          failure, cancellation and refund.
        </li>
        <li>
          Customers can then pay on the <Link href="/pay">checkout page</Link>.
        </li>
      </ol>
    ),
  },
  {
    title: "Currencies",
    body: (
      <p>
        Choose the currency everything is reported in under <Link href="/settings?tab=currencies">Settings, Currencies</Link>, and add
        an exchange rate for every other currency you charge in. Changing the reporting currency restates all history at the current
        rates. M-Pesa payments are always in Kenyan shillings.
      </p>
    ),
  },
  {
    title: "How the numbers are worked out",
    body: (
      <ul className="list-disc pl-5 space-y-1">
        <li>MRR is the monthly value of every active or past-due subscription. Annual plans count as one twelfth per month.</li>
        <li>Churn rate is the share of subscribers at the start of the last 30 days who cancelled during them.</li>
        <li>The forecast fits a trend model to daily MRR and shows 80% and 95% ranges, not guarantees.</li>
        <li>
          Risk scores and anomalies are rules over payment data: failed and past-due payments, scheduled cancellations, disputes,
          downgrades and M-Pesa renewals that are due. They do not use product usage.
        </li>
      </ul>
    ),
  },
  {
    title: "Live data or sample data",
    body: (
      <p>
        The badge at the top right shows <strong>Live data</strong> when the pages are reading from your database. If the API cannot be
        reached it shows <strong>Sample data</strong>, and the pages fall back to built-in example numbers so the layout still renders.
      </p>
    ),
  },
];

export default function HelpPage() {
  return (
    <div className="flex flex-col gap-5 p-4 lg:p-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Help</h1>
        <p className="mt-1 text-sm text-muted-foreground">How RevAgent works and how to set it up.</p>
      </div>
      {SECTIONS.map((section) => (
        <section
          key={section.title}
          className={`${CARD} p-5 flex flex-col gap-2 text-sm text-muted-foreground leading-relaxed [&_a]:text-primary [&_a:hover]:underline`}
        >
          <h2 className="text-base font-bold text-foreground">{section.title}</h2>
          {section.body}
        </section>
      ))}
    </div>
  );
}
