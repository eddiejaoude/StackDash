import { SiteFooter } from "@/components/site-footer";
import { SiteNav } from "@/components/site-nav";

// Each integration page renders its own <main id="main">.
export default function IntegrationsLayout({ children }: LayoutProps<"/integrations">) {
  return (
    <>
      <SiteNav anchorBase="/" />
      {children}
      <SiteFooter anchorBase="/" />
    </>
  );
}
