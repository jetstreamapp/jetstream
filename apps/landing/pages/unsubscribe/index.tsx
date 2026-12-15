import { EmailUnsubscribe } from '../../components/EmailUnsubscribe';
import Layout from '../../components/layouts/Layout';

export default function Page() {
  return <EmailUnsubscribe />;
}

Page.getLayout = function getLayout(page: React.ReactNode) {
  return (
    <Layout title="Email Preferences | Jetstream" omitFooter omitNavigation>
      {page}
    </Layout>
  );
};
