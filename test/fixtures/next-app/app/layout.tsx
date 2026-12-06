import { Header } from '../components/Header';

export default function RootLayout(props: { children?: unknown }): unknown {
  void props.children;
  return <Header />;
}
