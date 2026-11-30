"""How many calls in a Python package resolve to a function without inference (#83).

    uv run python probe_call_resolution.py <project folder> <package>

The evidence for leaving fan-in and fan-out out of structure_check.py. A call counts as resolved
only through what the module itself says: a function or class it defines, a name it imports from
a project module that defines it, or `module.f()` through a module it imports. Everything else is
unknown, because naming its target takes type inference: `self.f()` (a subclass may override f),
`obj.f()`, a call through a parameter or a local, `getattr`, a call of a call. A builtin or a name
imported from outside the package is external, neither a project edge nor unknown.

It prints how the package's call sites split, then how many functions would get a known number:
fan-out is known when no call in the function is unknown; fan-in when the function is a plain,
undecorated module-level function that no unknown call could reach by its name and that is never
passed around as a value. Not shipped; `init` copies `tools/`.
"""

from __future__ import annotations

import ast
import builtins
import collections
import pathlib
import sys
from collections.abc import Iterator
from dataclasses import dataclass, field

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools" / "python"))

from structure_check import NESTED_SCOPES, python_files  # noqa: E402

BUILTINS = frozenset(dir(builtins))


@dataclass
class Module:
    name: str
    tree: ast.Module
    defined: set[str]
    # local name -> (module, attribute): `from m import a` is (m, a), `import m` is (m, None)
    imported: dict[str, tuple[str, str | None]] = field(default_factory=dict)


def resolve_import_from(module: Module, node: ast.ImportFrom, is_package: bool) -> str:
    if not node.level:
        return node.module or ""
    parts = module.name.split(".")
    keep = len(parts) - node.level + (1 if is_package else 0)
    return ".".join([*parts[:keep], *([node.module] if node.module else [])])


def imports_in(
    node: ast.AST, module: Module, is_package: bool
) -> dict[str, tuple[str, str | None]]:
    """Local name -> where it was imported from, for one import statement; none for the rest."""
    if isinstance(node, ast.Import):
        return {(a.asname or a.name).split(".")[0]: (a.name, None) for a in node.names}
    if isinstance(node, ast.ImportFrom):
        source = resolve_import_from(module, node, is_package)
        return {a.asname or a.name: (source, a.name) for a in node.names}
    return {}


def record_imports(module: Module, is_package: bool) -> None:
    for node in ast.walk(module.tree):
        module.imported.update(imports_in(node, module, is_package))


def load(root: pathlib.Path, package: str) -> dict[str, Module]:
    modules: dict[str, Module] = {}
    for name, rel in python_files(root, [package]).items():
        try:
            tree = ast.parse((root / rel).read_text(encoding="utf-8"))
        except SyntaxError:
            continue
        definitions = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
        defined = {node.name for node in tree.body if isinstance(node, definitions)}
        modules[name] = Module(name, tree, defined)
        record_imports(modules[name], rel.endswith("__init__.py"))
    return modules


def in_package(name: str, modules: dict[str, Module]) -> bool:
    return name in modules or any(known.startswith(f"{name}.") for known in modules)


def classify_name(module: Module, name: str, modules: dict[str, Module]) -> str:
    if name in module.defined:
        return "project: defined in the module"
    if name in module.imported:
        source, attribute = module.imported[name]
        if not in_package(source, modules):
            return "external: imported from a library"
        if attribute is None or attribute in modules.get(source, module).defined:
            return "project: imported from a project module"
        if f"{source}.{attribute}" in modules:
            return "project: imported from a project module"
        return "unknown: imported from a project module, not a definition"
    if name in BUILTINS:
        return "external: builtin"
    return "unknown: a local or a parameter"


def classify(call: ast.Call, module: Module, modules: dict[str, Module]) -> str:
    target = call.func
    if isinstance(target, ast.Name):
        return classify_name(module, target.id, modules)
    if not isinstance(target, ast.Attribute):
        return "unknown: a call of a call or a subscript"
    owner = target.value
    if isinstance(owner, ast.Name) and module.imported.get(owner.id, ("", ""))[1] is None:
        source = module.imported[owner.id][0]
        return "project: module.f()" if in_package(source, modules) else "external: library.f()"
    if isinstance(owner, ast.Name) and owner.id in ("self", "cls"):
        return "unknown: self.f(), which a subclass may override"
    return "unknown: a method of a value"


def own_nodes(node: ast.AST) -> Iterator[ast.AST]:
    """`node` and what is under it, not entering a nested function, class or lambda."""
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.Lambda, *NESTED_SCOPES)):
            continue
        yield child
        yield from own_nodes(child)


@dataclass
class Census:
    sites: collections.Counter[str] = field(default_factory=collections.Counter)
    unknown_names: collections.Counter[str] = field(default_factory=collections.Counter)
    value_names: collections.Counter[str] = field(default_factory=collections.Counter)
    functions: list[tuple[ast.FunctionDef | ast.AsyncFunctionDef, bool, bool]] = field(
        default_factory=list
    )


def survey_calls(module: Module, modules: dict[str, Module], census: Census) -> set[int]:
    """Count each call site by kind; return the ids of the expressions that are called."""
    called: set[int] = set()
    for node in ast.walk(module.tree):
        if not isinstance(node, ast.Call):
            continue
        called.add(id(node.func))
        kind = classify(node, module, modules)
        census.sites[kind] += 1
        if kind.startswith("unknown") and isinstance(node.func, ast.Attribute):
            census.unknown_names[node.func.attr] += 1
    return called


def calls_unknown(function: ast.AST, module: Module, modules: dict[str, Module]) -> bool:
    return any(
        classify(call, module, modules).startswith("unknown")
        for call in own_nodes(function)
        if isinstance(call, ast.Call)
    )


def survey(module: Module, modules: dict[str, Module], census: Census) -> None:
    called = survey_calls(module, modules, census)
    for node in ast.walk(module.tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and id(node) not in called:
            census.value_names[node.id] += 1
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out_known = not calls_unknown(node, module, modules)
            census.functions.append((node, out_known, node in module.tree.body))


def fan_in_known(census: Census, node: ast.FunctionDef | ast.AsyncFunctionDef, top: bool) -> bool:
    reachable_unseen = census.unknown_names[node.name] or census.value_names[node.name]
    return top and not node.decorator_list and not reachable_unseen


def main() -> int:
    root, package = pathlib.Path(sys.argv[1]), sys.argv[2]
    modules = load(root, package)
    census = Census()
    for module in modules.values():
        survey(module, modules, census)
    total = sum(census.sites.values())
    print(f"{total} call sites in {len(modules)} modules of {root.name}/{package}\n")
    for kind, count in census.sites.most_common():
        print(f"{count:7d} {100 * count / total:5.1f}%  {kind}")
    by_side = {
        side: sum(n for kind, n in census.sites.items() if kind.startswith(side))
        for side in ("project", "unknown", "external")
    }
    print(f"\n{by_side}")
    functions = len(census.functions)
    out_known = sum(1 for _, known, _ in census.functions if known)
    in_known = sum(1 for node, _, top in census.functions if fan_in_known(census, node, top))
    both = sum(
        1 for node, known, top in census.functions if known and fan_in_known(census, node, top)
    )
    print(
        f"{functions} functions: fan-out known for {out_known} ({100 * out_known // functions}%), "
        f"fan-in for {in_known} ({100 * in_known // functions}%), "
        f"both for {both} ({100 * both // functions}%)"
    )
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    sys.exit(main())
