import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * Хук ниже раннего return: первый рендер (идёт загрузка) его не вызывает,
 * второй вызывает, и React роняет приложение — «Rendered more hooks than during
 * the previous render». Так 0.9.103 падала на старте; ни tsc, ни тесты расчётов
 * этого не видят, поэтому проверяем исходники всех экранов.
 */
const ROOT = path.resolve(__dirname, '..');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sources(full);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [full] : [];
  });
}

function hookName(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
  return /^use[A-Z]/.test(name) ? name : null;
}

/** Хуки, вызванные после return в той же функции (вложенные функции — отдельно). */
export function hooksAfterReturn(code: string, file = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visitFunction = (fn: ts.FunctionLikeDeclaration) => {
    let returned = false;
    const visit = (node: ts.Node) => {
      if (ts.isFunctionLike(node)) return;
      const hook = hookName(node);
      if (hook && returned) found.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${hook}`);
      ts.forEachChild(node, visit);
      if (ts.isReturnStatement(node)) returned = true;
    };
    if (fn.body) ts.forEachChild(fn.body, visit);
  };
  const walk = (node: ts.Node) => {
    if (ts.isFunctionLike(node) && 'body' in node) visitFunction(node as ts.FunctionLikeDeclaration);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return found;
}

describe('порядок хуков', () => {
  it('ловит хук после раннего return', () => {
    expect(hooksAfterReturn('function A() { const [x] = useState(0); if (x) { return null; } const y = useMemo(() => x, [x]); return y; }')).toEqual(['x.tsx:1 useMemo']);
  });

  it('не ругается на return внутри колбэка', () => {
    expect(hooksAfterReturn('function A() { const x = useMemo(() => { return 1; }, []); const y = useRef(x); return y; }')).toEqual([]);
  });

  it('во всех экранах и компонентах хуки стоят до первого return', () => {
    const files = [...sources(path.join(ROOT, 'app')), ...sources(path.join(ROOT, 'src'))];
    expect(files.length).toBeGreaterThan(50);
    expect(files.flatMap((f) => hooksAfterReturn(fs.readFileSync(f, 'utf8'), path.relative(ROOT, f).replace(/\\/g, '/')))).toEqual([]);
  });
});
