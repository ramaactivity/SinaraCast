import SinaraCast from "../components/sinaracast/SinaraCast";

// Static: the whole app is a client component that loads its data in the browser, so the
// page is served from the CDN instead of running a function on every visit (Vercel Hobby
// Active CPU is limited to 4h per 30 days).
export default function Page() {
  return <SinaraCast />;
}
