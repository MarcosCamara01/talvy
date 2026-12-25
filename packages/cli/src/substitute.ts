import ts from "typescript";
import { getPropertyNameText } from "./ast.js";

function setParent(node: ts.Node, parent: ts.Node | undefined): void {
  Object.assign(node, { parent });
}

/** `name` in `{ name: 1 }`, `row.name` and `{ name: other } = row` is a word, not a reference. */
function isReference(identifier: ts.Identifier): boolean {
  const { parent } = identifier;
  if (parent === undefined) {
    return true;
  }
  if (ts.isPropertyAccessExpression(parent)) {
    return parent.expression === identifier;
  }
  if (ts.isBindingElement(parent) || ts.isParameter(parent) || ts.isVariableDeclaration(parent)) {
    return parent.initializer === identifier;
  }
  return !(
    (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertySignature(parent)) &&
    parent.name === identifier
  );
}

/** Whether a part of the code refers to a name that `matches`. */
export function mentions(node: ts.Node, matches: (identifier: ts.Identifier) => boolean): boolean {
  if (ts.isIdentifier(node)) {
    return isReference(node) && matches(node);
  }
  return !ts.isTypeNode(node) && ts.forEachChild(node, (child) => mentions(child, matches)) === true;
}

/**
 * Copies code with some names replaced. What does not change keeps its place in the old tree, so its names still mean
 * what they meant there. New nodes take the place of the ones they replace, so findings point at the same line.
 */
export function substitute(
  root: ts.Expression,
  replace: (identifier: ts.Identifier) => ts.Expression | null,
): ts.Expression {
  const adopted = new Set<ts.Node>();
  const { transformed } = ts.transform(root, [
    ({ factory, ...context }) =>
      (start) => {
        const visit = (node: ts.Node): ts.Node => {
          if (ts.isTypeNode(node)) {
            return node;
          }
          if (ts.isShorthandPropertyAssignment(node)) {
            const value = replace(node.name);
            if (value === null) {
              return node;
            }
            adopted.add(value);
            return ts.setTextRange(factory.createPropertyAssignment(node.name.text, value), node);
          }
          if (ts.isIdentifier(node)) {
            const value = isReference(node) ? replace(node) : null;
            if (value === null) {
              return node;
            }
            adopted.add(value);
            return value;
          }
          return ts.visitEachChild(node, visit, { factory, ...context });
        };
        const changed = visit(start);
        return ts.isExpression(changed) ? changed : start;
      },
  ]);
  const [result = root] = transformed;

  const connect = (node: ts.Node, parent: ts.Node | undefined): void => {
    if (adopted.has(node) || node.parent !== undefined) {
      return;
    }
    setParent(node, parent);
    ts.forEachChild(node, (child) => connect(child, node));
  };
  connect(result, root.parent);
  return result;
}

/** An object made of properties that already exist somewhere else in the code. */
export function createObject(
  properties: Iterable<readonly [name: string, value: ts.Expression | ts.MethodDeclaration]>,
  /** Stands for the properties that nobody can read. */
  hidden: ts.Expression | null,
  position: ts.Node,
): ts.ObjectLiteralExpression {
  const { factory } = ts;
  const object = factory.createObjectLiteralExpression([
    ...(hidden === null ? [] : [factory.createSpreadAssignment(hidden)]),
    ...[...properties].map(([name, value]) =>
      ts.isMethodDeclaration(value) ? value : factory.createPropertyAssignment(name, value),
    ),
  ]);
  ts.setTextRange(object, position);
  setParent(object, position);
  for (const property of object.properties) {
    if (property.parent === undefined) {
      ts.setTextRange(property, position);
      setParent(property, object);
      if (property.name !== undefined && getPropertyNameText(property.name) !== null) {
        setParent(property.name, property);
      }
    }
  }
  return object;
}

/** `undefined`, at the place of the parameter that nobody passed. */
export function createUndefined(position: ts.Node): ts.Expression {
  const value = ts.setTextRange(ts.factory.createIdentifier("undefined"), position);
  setParent(value, position);
  return value;
}

/** What `const { name } = owner` takes out: `owner.name`. The owner keeps its place in the code. */
export function createPropertyRead(owner: ts.Expression, name: string, position: ts.Node): ts.Expression {
  const read = ts.setTextRange(ts.factory.createPropertyAccessExpression(owner, name), position);
  setParent(read, position);
  setParent(read.name, read);
  return read;
}
