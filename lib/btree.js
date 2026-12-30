// © Vexify 2026 All Rights Reserved.
/**
 * JSQL B-Tree 索引引擎
 * O(log n) 查找/插入/删除，支持范围查询和复合键
 */
const { createError } = require('./errors');

class BTreeNode {
    constructor(leaf = true) {
        this.keys = [];       // 索引键值
        this.values = [];     // 对应的行号数组
        this.children = [];   // 子节点
        this.leaf = leaf;
        this.next = null;     // 叶子节点链表（范围查询用）
    }
}

class BTree {
    /**
     * @param {number} order - B-Tree 阶数，默认 64
     * @param {boolean} unique - 是否唯一索引
     */
    constructor(order = 64, unique = false) {
        if (typeof order !== 'number' || !Number.isFinite(order)) {
            throw new Error(`BTree order must be a finite number (got ${order})`);
        }
        // order=3 属于 2-3 树，删除时的 merge 需要「三个 1-key 子节点 + 分隔键 = 3 keys」
        // 塞进一个最多 2 keys 的节点，B-tree 的标准 borrow/merge 在数学上做不到，
        // 必须换一整套 2-3 树删除算法（或者用 2-3-4 树即 order=4 等价替身）。
        // 这里把 order<4 归一化成 4：多路树的所有查询语义（search/range/entries/prefix）
        // 与 order 无关，唯一区别是节点最多存 3 个 key 而不是 2 个 —— 只会更平衡。
        //
        // 以前不归一化时 _minKeys = floor(order/2)-1 = 0，允许空节点；_splitChild 在
        // 只剩 2 个 key 的节点上算出的分隔键下标又超出了右半边界，于是右子节点为空、
        // 父节点出现重复分隔键 —— 插入 19,7,12 后根节点 keys 变成 [19,19]，
        // 之后混合增删会静默丢索引条目。
        this._requestedOrder = order;
        this._order = Math.max(4, Math.trunc(order));
        this._unique = unique;
        this._root = new BTreeNode();
        this._size = 0;
        // 必须用归一化后的 this._order 计算下界，否则 order=3 会算出 _minKeys=0
        // （允许空节点），删除时 merge/borrow 判定全错，最后留下 64 条幽灵条目。
        this._minKeys = Math.floor(this._order / 2) - 1;
        this._minDegree = Math.ceil(this._order / 2);
    }

    get size() { return this._size; }

    // ============================================================
    // 插入
    // ============================================================

    insert(key, rowIndex) {
        const root = this._root;

        // 根节点满 → 分裂
        if (root.keys.length === this._order - 1) {
            const newRoot = new BTreeNode(false);
            newRoot.children.push(root);
            this._splitChild(newRoot, 0);
            this._root = newRoot;
            this._insertNonFull(newRoot, key, rowIndex);
        } else {
            this._insertNonFull(root, key, rowIndex);
        }
        this._size++;
    }

    _lowerBound(keys, key) {
        let lo = 0, hi = keys.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (keys[mid] < key) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    _insertNonFull(node, key, rowIndex) {
        if (node.leaf) {
            // 顺序追加快路径（自增主键 / 已排序批量导入）：key 大于当前末键时直接 push，
            // 省掉二分查找和 splice 的返回值分配。批量插入 100 万行时是主要热点。
            const keys = node.keys;
            const last = keys.length - 1;
            if (last < 0 || key > keys[last]) {
                keys.push(key);
                node.values.push([rowIndex]);
                return;
            }
            const i = this._lowerBound(keys, key);

            if (i < keys.length && keys[i] === key) {
                if (this._unique) {
                    // S12-13：唯一模式重复键不能静默丢弃行号，抛唯一约束冲突（1062）。
                    throw createError('ER_DUP_ENTRY', String(key), 'UNIQUE');
                }
                if (!node.values[i].includes(rowIndex)) {
                    node.values[i].push(rowIndex);
                }
                this._size--;
                return;
            }

            keys.splice(i, 0, key);
            node.values.splice(i, 0, [rowIndex]);
        } else {
            let i = this._route(node, key);
            if (node.children[i] && node.children[i].keys.length === this._order - 1) {
                this._splitChild(node, i);
                i = this._route(node, key);
            }
            this._insertNonFull(node.children[i], key, rowIndex);
        }
    }

    _splitChild(parent, index) {
        const child = parent.children[index];
        const newChild = new BTreeNode(child.leaf);
        const mid = Math.floor((this._order - 1) / 2);

        // 分隔键下标：必须保证左、右两侧都至少留 1 个 key。
        // 节点满时 keys.length === order-1，右半从 sepIdx+1 开始，
        // 所以 sepIdx <= order-3。取 min(mid, order-3)：order>=4 时 mid <= order-3 恒成立
        // （order=4 → 1, order=5 → 2, order=6 → 2, order=64 → 31），行为与标准 B-tree 一致。
        const sepIdx = Math.max(0, Math.min(mid, this._order - 3));

        const midKey = child.keys[sepIdx];
        const midVal = child.values[sepIdx];

        if (child.leaf) {
            // 叶子：右半移到新节点；分隔键保留在左叶（它是真实数据键），父节点只存副本
            newChild.keys = child.keys.splice(sepIdx + 1);
            newChild.values = child.values.splice(sepIdx + 1);
            newChild.next = child.next;
            child.next = newChild;
        } else {
            // 内部：分隔键提升到父节点并从子节点移除，保持 children = keys + 1
            newChild.keys = child.keys.splice(sepIdx + 1);
            newChild.values = child.values.splice(sepIdx + 1);
            child.keys.splice(sepIdx, 1);
            child.values.splice(sepIdx, 1);
            newChild.children = child.children.splice(sepIdx + 1);
        }

        parent.keys.splice(index, 0, midKey);
        parent.values.splice(index, 0, midVal);
        parent.children.splice(index + 1, 0, newChild);
    }

    // ============================================================
    // 查找
    // ============================================================

    /**
     * 内部节点路由：返回 key 应下降到的子节点下标。
     * 命中分隔键副本时，根据左子树最大键判定真实数据所在子树
     * （分隔键副本可能在左子树作为最大值，或在右子树作为最小值）。
     */
    _route(node, key) {
        let i = this._lowerBound(node.keys, key);
        // 叶子节点没有子节点可路由（children[i] 为 undefined），直接返回下界，避免崩溃。
        if (i < node.keys.length && node.keys[i] === key && node.children[i]) {
            return this._getMax(node.children[i]).key === key ? i : i + 1;
        }
        return i;
    }

    /**
     * 精确查找（始终下探到叶子取真实数据；内部分隔键只是叶子的副本，仅用于导航）
     * @returns {number[]} 行号数组；未找到时返回空数组
     */
    search(key) {
        let node = this._root;
        while (!node.leaf) node = node.children[this._route(node, key)];
        const i = this._lowerBound(node.keys, key);
        return (i < node.keys.length && node.keys[i] === key) ? node.values[i] : [];
    }

    searchMany(keys) {
        if (!keys || keys.length === 0) return [];
        const out = [];
        const seen = new Set();
        for (let i = 0; i < keys.length; i++) {
            const hits = this.search(keys[i]);
            for (let j = 0; j < hits.length; j++) {
                const idx = hits[j];
                if (!seen.has(idx)) {
                    seen.add(idx);
                    out.push(idx);
                }
            }
        }
        return out;
    }

    prefix(prefix) {
        if (prefix === undefined || prefix === null) return [];
        const p = String(prefix);
        const result = [];
        let node = this._findLeaf(p);
        while (node) {
            for (let i = 0; i < node.keys.length; i++) {
                const k = node.keys[i];
                const s = k === undefined || k === null ? '' : String(k);
                // 不能假设键按字典序排序（数字键按数值序），必须检查所有键
                if (s.startsWith(p)) {
                    for (const __e of node.values[i]) result.push(__e);
                }
            }
            node = node.next;
        }
        return result;
    }

    /**
     * 范围查询 [min, max]
     */
    range(min, max) {
        const result = [];
        let node = this._findLeaf(min);

        while (node) {
            for (let i = 0; i < node.keys.length; i++) {
                const k = node.keys[i];
                if (k > max) return result;
                if (k >= min) {
                    for (const __e of node.values[i]) result.push(__e);
                }
            }
            node = node.next;
        }
        return result;
    }

    /**
     * 大于查询（严格开区间，不含 min 本身）
     */
    greaterThan(min) {
        const result = [];
        let node = this._findLeaf(min);
        while (node) {
            for (let i = 0; i < node.keys.length; i++) {
                if (node.keys[i] > min) for (const __e of node.values[i]) result.push(__e);
            }
            node = node.next;
        }
        return result;
    }

    greaterThanEqual(min) {
        const result = [];
        let node = this._findLeaf(min);
        while (node) {
            for (let i = 0; i < node.keys.length; i++) {
                if (node.keys[i] >= min) for (const __e of node.values[i]) result.push(__e);
            }
            node = node.next;
        }
        return result;
    }

    /**
     * 小于查询（严格开区间，不含 max 本身）
     */
    lessThan(max) {
        const result = [];
        let node = this._root;
        while (!node.leaf) node = node.children[0];
        while (node) {
            for (let i = 0; i < node.keys.length; i++) {
                if (node.keys[i] < max) for (const __e of node.values[i]) result.push(__e);
                else return result;
            }
            node = node.next;
        }
        return result;
    }

    lessThanEqual(max) {
        const result = [];
        let node = this._root;
        while (!node.leaf) node = node.children[0];
        while (node) {
            for (let i = 0; i < node.keys.length; i++) {
                if (node.keys[i] <= max) for (const __e of node.values[i]) result.push(__e);
                else return result;
            }
            node = node.next;
        }
        return result;
    }

    _findLeaf(key) {
        let node = this._root;
        while (!node.leaf) {
            node = node.children[this._lowerBound(node.keys, key)];
        }
        return node;
    }

    // ============================================================
    // 删除
    // ============================================================

    remove(key, rowIndex) {
        if (!this._root) return false;
        const removed = this._removeFromNode(this._root, key, rowIndex);
        // 返回值区分三种情况：
        //   0        → 什么都没删（key 或 rowIndex 不存在）
        //   1 / 'key'→ 整个键被删掉（该 key 的最后一个 rowIndex）
        //   2 / 'row'→ 只删掉该 key 下的某一行，键仍在（#53）
        // size 统计的是 distinct keys，所以只有「键消失」时才递减。
        if (removed === 2) {
            // 键仍存在，size 不变；分隔键也无需重建
        } else if (removed) {
            this._size--;
            if (!this._root.leaf) this._fixSeparators(this._root);
        }
        if (this._root.keys.length === 0 && !this._root.leaf && this._root.children.length > 0) {
            this._root = this._root.children[0];
        }
        // 对外契约是布尔值：删掉了行就是 true（此前重复 key 场景错误地返回 false）
        return !!removed;
    }

    _removeFromNode(node, key, rowIndex) {
        if (node.leaf) {
            const i = this._lowerBound(node.keys, key);
            if (i >= node.keys.length || node.keys[i] !== key) return 0;
            if (!node.values[i].includes(rowIndex)) return 0;
            const vals = node.values[i].filter(v => v !== rowIndex);
            if (vals.length === 0) {
                node.keys.splice(i, 1);
                node.values.splice(i, 1);
                return 1;
            }
            node.values[i] = vals;
            return 2;
        }

        let i = this._route(node, key);

        // 下降前确保子节点有足够键，避免欠满子节点
        const child = node.children[i];
        if (child.keys.length <= this._minKeys) {
            i = this._rebalanceChild(node, i);
        }
        return this._removeFromNode(node.children[i], key, rowIndex);
    }

    _rebalanceChild(parent, i) {
        if (i > 0 && parent.children[i - 1].keys.length > this._minKeys) {
            this._borrowFromLeft(parent, i);
            return i;
        }
        if (i + 1 < parent.children.length && parent.children[i + 1].keys.length > this._minKeys) {
            this._borrowFromRight(parent, i);
            return i;
        }
        if (i > 0) {
            this._mergeChildren(parent, i - 1);
            return i - 1;
        }
        this._mergeChildren(parent, i);
        return i;
    }

    _borrowFromLeft(parent, i) {
        const left = parent.children[i - 1];
        const right = parent.children[i];
        if (right.leaf) {
            // 叶子节点：移动左叶最大键到右叶最小位置
            const k = left.keys.pop();
            const v = left.values.pop();
            right.keys.unshift(k);
            right.values.unshift(v);
            // 父节点分隔键应为左叶新的最大值（pop 后的最后一个键）
            parent.keys[i - 1] = left.keys[left.keys.length - 1];
            parent.values[i - 1] = left.values[left.values.length - 1];
        } else {
            right.keys.unshift(parent.keys[i - 1]);
            right.values.unshift(parent.values[i - 1]);
            parent.keys[i - 1] = left.keys.pop();
            parent.values[i - 1] = left.values.pop();
            right.children.unshift(left.children.pop());
        }
    }

    _borrowFromRight(parent, i) {
        const left = parent.children[i];
        const right = parent.children[i + 1];
        if (left.leaf) {
            // 叶子节点：用被移动的键而非旧分隔键，避免重复
            const k = right.keys.shift();
            const v = right.values.shift();
            left.keys.push(k);
            left.values.push(v);
            parent.keys[i] = k;
            parent.values[i] = v;
        } else {
            left.keys.push(parent.keys[i]);
            left.values.push(parent.values[i]);
            parent.keys[i] = right.keys.shift();
            parent.values[i] = right.values.shift();
            left.children.push(right.children.shift());
        }
    }

    /**
     * 修复内部节点的分隔键：keys[i] 必须是一个**确实存在于 child[i] 里**的键。
     *
     * 背景：分隔键的约定是「左子树的最大键」（叶子上存真实数据，父节点存副本）。
     * remove() 删掉叶子上的某个键后，如果那个键正好是父节点的分隔键副本，
     * 分隔键就会指向一个已经不存在的值 —— 树还能路由对，但内部键不再严格递增，
     * 下一次 borrow/merge 就会把它复制成重复键，直接破坏结构。
     *
     * 最小复现（BTree(4)）：
     *   +28:1 +24:4 +0:0 +14:2 -24:4 +25:4 +24:2 +28:1 -26:2
     * 前 8 步都正常，第 9 步把 keys=[24,25] 变成 [24,24]。
     */
    _fixSeparators(node) {
        if (node.leaf) return;
        for (let i = 0; i < node.keys.length; i++) {
            const m = this._getMax(node.children[i]);
            node.keys[i] = m.key;
            node.values[i] = m.value;
        }
        for (const c of node.children) this._fixSeparators(c);
    }

    _getMax(node) {
        while (!node.leaf) node = node.children[node.children.length - 1];
        const i = node.keys.length - 1;
        return { key: node.keys[i], value: node.values[i] };
    }

    _mergeChildren(parent, index) {
        const left = parent.children[index];
        const right = parent.children[index + 1];
        const midKey = parent.keys[index];
        const midVal = parent.values[index];

        // 叶子节点：分隔键是叶子的副本（已在 left 或 right 中），不能重复压入
        if (!left.leaf) {
            left.keys.push(midKey);
            left.values.push(midVal);
        }
        for (const __e of right.keys) left.keys.push(__e);
        for (const __e of right.values) left.values.push(__e);
        if (!left.leaf) for (const __e of right.children) left.children.push(__e);
        if (left.leaf) left.next = right.next;

        parent.keys.splice(index, 1);
        parent.values.splice(index, 1);
        parent.children.splice(index + 1, 1);
    }

    // ============================================================
    // 遍历
    // ============================================================

    /**
     * 获取所有索引条目（仅叶子数据，分隔键为内部副本，不重复计入）
     */
    entries() {
        const result = [];
        let node = this._root;
        while (node && !node.leaf) node = node.children[0];
        while (node) {
            for (let i = 0; i < node.keys.length; i++) {
                result.push({ key: node.keys[i], value: node.values[i] });
            }
            node = node.next;
        }
        return result;
    }

    /**
     * 清空索引
     */
    clear() {
        this._root = new BTreeNode();
        this._size = 0;
    }

    /**
     * 重建索引（从数据行批量构建）
     */
    rebuild(rows, getKey) {
        this.clear();
        for (let i = 0; i < rows.length; i++) {
            const key = getKey(rows[i]);
            if (key !== undefined && key !== null) {
                this.insert(key, i);
            }
        }
    }

    /**
     * 批量加载：从已排序的 [key, rowIndex] 数组底部向上构建
     * O(n) 时间，适合大数据量批量构建
     *
     * @deprecated 已移除（6.3.4）。原因：本方法用 `child.keys[0]` 作为内部分隔键，
     * 而 insert/_splitChild 路径的分隔键是「左叶最大键的副本」，两者语义不一致。
     * 混用会导致 search/range 漏查或错查。当前索引构建统一走 insert()
     * （见 table.js 的 rebuild 路径），本方法无任何调用方，故直接移除而非修复。
     */
}

module.exports = BTree;