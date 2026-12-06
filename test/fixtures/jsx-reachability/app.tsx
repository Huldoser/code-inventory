import { Card, Modal, UI, UnusedComponent } from './components';

export function App(): unknown {
  void UnusedComponent;
  return (
    <Card label="hello">
      <UI.Tag />
      <Modal />
    </Card>
  );
}
