import { Hero } from '../../components/Hero';
import { loadSeo } from '../../lib/data';

export function generateMetadata(): { title: string } {
  return { title: loadSeo() };
}

export default function MarketingPage(): unknown {
  return <Hero />;
}
