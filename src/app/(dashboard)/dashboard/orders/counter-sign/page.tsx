import Link from "next/link";
import type { Route } from "next";
import { Amiri, Cairo } from "next/font/google";
import QRCode from "qrcode";
import { PrintButton } from "@/components/PrintButton";
import { requireAuth } from "@/lib/auth";
import { counterUrl, displayUrl, websiteUrl } from "@/lib/counter";

const signHeading = Amiri({ subsets: ["arabic"], weight: ["700"], variable: "--font-sign-heading" });
const signBody = Cairo({ subsets: ["arabic", "latin"], weight: ["600", "700", "800"], variable: "--font-sign-body" });

type SignPageProps = {
  searchParams: Promise<{ size?: string }>;
};

const STEPS = ["صوّر الكود بكاميرا موبايلك", "ارفع صورك واختار المقاس", "قول الرقم اللي هيظهرلك للموظف"];
const AR_DIGITS = ["١", "٢", "٣"];

/**
 * The printable sign for the studio counter (website PRD §5.8): a QR code to the website's walk-in print page
 * (/counter), made here without any outside service. The website's address comes from MYSTUDIO_WEBSITE_URL
 * (or WEBSITE_URL); in development it falls back to the local website.
 */
export default async function CounterSignPage({ searchParams }: SignPageProps) {
  await requireAuth();
  const { size } = await searchParams;
  const paper = size === "a4" ? "a4" : "a5";
  const origin = websiteUrl();
  const url = origin ? counterUrl(origin) : null;
  // Error correction M survives a scuffed or glare-hit print; the URL is short, so the code stays coarse.
  const svg = url ? await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 0, color: { dark: "#16130f", light: "#ffffff" } }) : null;

  return (
    <div className="page">
      {/* The printed page is exactly the sign: A5 or A4, portrait, no margins. */}
      <style>{`@page { size: ${paper.toUpperCase()} portrait; margin: 0; }`}</style>

      <section className="page-head reveal">
        <div>
          <h1>Counter QR sign</h1>
          <p className="page-subtitle">
            Print it and put it by the counter. Customers scan it, upload their photos and get a short number to say
            at the counter; their orders show under Online Orders → Walk-in today.
          </p>
        </div>
        <Link className="btn ghost" href={"/dashboard/orders?status=walkin" as Route}>
          Walk-in queue
        </Link>
      </section>

      <section className="card stack reveal">
        <div className="sign-controls">
          <nav className="filter-chips" aria-label="Paper size">
            {(["a5", "a4"] as const).map((p) => (
              <Link
                key={p}
                href={`/dashboard/orders/counter-sign?size=${p}` as Route}
                className={`chip${paper === p ? " accent is-current" : ""}`}
                aria-current={paper === p ? "page" : undefined}
              >
                {p.toUpperCase()}
              </Link>
            ))}
          </nav>
          {url ? <PrintButton label={`Print ${paper.toUpperCase()} sign`} /> : null}
        </div>
        {url ? (
          <p className="help-text">
            The code opens <strong dir="ltr">{url}</strong>. Set <code>MYSTUDIO_WEBSITE_URL</code> to the website&apos;s
            real address before printing the sign for the studio, and scan the printout once with a phone to check it.
          </p>
        ) : (
          <p className="help-text" role="alert" style={{ color: "var(--danger-500)" }}>
            The website&apos;s address isn&apos;t set. Add <code>MYSTUDIO_WEBSITE_URL</code> (for example
            https://mystudioeg.com) to this app&apos;s environment and redeploy; the QR code appears here then.
          </p>
        )}
      </section>

      {url && svg ? (
        <div className="sign-preview">
          <article
            className={`counter-sign${paper === "a4" ? " is-a4" : ""} ${signHeading.variable} ${signBody.variable}`}
            lang="ar"
            dir="rtl"
            aria-label="Printable counter sign"
          >
            <header>
              <p className="sign-brand">ماي ستوديو</p>
              <p className="sign-since">
                <bdi dir="ltr">My Studio</bdi> · من <bdi dir="ltr">1955</bdi>
              </p>
            </header>
            <div>
              <p className="sign-title">اطبع صورك من موبايلك</p>
              <p className="sign-sub">واستلمها النهارده من الاستوديو</p>
            </div>
            <div className="sign-qr" role="img" aria-label={`QR code: ${url}`} dangerouslySetInnerHTML={{ __html: svg }} />
            <ol className="sign-steps">
              {STEPS.map((s, i) => (
                <li key={s}>
                  <span className="sign-step-no" aria-hidden="true">
                    {AR_DIGITS[i]}
                  </span>
                  {s}
                </li>
              ))}
            </ol>
            <p className="sign-url">
              أو افتح <bdi dir="ltr">{displayUrl(url)}</bdi>
            </p>
          </article>
        </div>
      ) : null}
    </div>
  );
}
