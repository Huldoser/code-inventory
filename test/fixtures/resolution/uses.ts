import build, { App, Box, Child, DatabaseStore, Leaf, api, type Store } from './library.ts';
import { App as RenamedApp } from './library.ts';
import * as library from './library.ts';

const app = new App();
app.request('a');
app.header('b');
app.plain();
new RenamedApp().plain();
const { plain, request: ask } = app;
plain();
ask('c');

const store: Store = new DatabaseStore();
store.load();
const literal: Store = { load: () => 5 };
function read(source?: Store): number | undefined {
  return source?.load();
}
read(literal);
read({
  load() {
    return 6;
  },
});
function unpack({ load }: Store): number {
  return load();
}
unpack(store);

api.list();
api.get();
library.api['get']();
library.default();
build();

const child = new Child(2);
child.start();
child.hook();
new Leaf();

function save(): void {}
const service = { save, store: save };
service.save();
service.store();
const nested = { a: { b: () => 1 } };
nested.a.b();

const box = new Box();
void box.value;
box.value = 2;
box.value += 1;
box.value++;
box['value'] = 3;
const { value } = box;
void value;

let once = () => 1;
once();

let twice = () => 1;
twice = () => 2;
twice();

class Cat {
  speak(): void {}
}
class Dog {
  speak(): void {}
}
function greet(animal: Cat | Dog): void {
  animal.speak();
}
greet(new Cat());
greet(new Dog());

/** Required by the standard library, so nothing here calls it. */
const handler: ProxyHandler<object> = {
  get(target, key) {
    return Reflect.get(target, key);
  },
};
new Proxy({}, handler);
