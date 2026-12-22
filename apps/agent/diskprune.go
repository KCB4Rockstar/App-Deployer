package main

import (
	"container/heap"
	"sort"
)

// The folder tree a disk scan answers with (readDiskUsage, agents from 0.41.0). Every folder's size is complete
// (everything under it, on the scanned filesystem), but only the big folders are kept as nodes, so the answer stays
// small however many folders the disk has: the rest are folded into their parent's `o` (other folders) figure.
type duNode struct {
	Name string `json:"n"`
	// Everything under it, in bytes on disk (allocated blocks, so sparse files count what they really take).
	Size int64 `json:"s"`
	// Files under it, at any depth.
	Files int64 `json:"f"`
	// What the files directly in it take, and the folders not kept as nodes: their total and how many.
	Here   int64     `json:"h,omitempty"`
	Other  int64     `json:"o,omitempty"`
	OtherN int64     `json:"on,omitempty"`
	Kids   []*duNode `json:"k,omitempty"`
}

const (
	// While walking, a folder keeps at most this many subfolders, and none smaller than duKeepMin.
	duKeepKids = 40
	duKeepMin  = 1 << 20
	// The answer has at most this many folders.
	duMaxNodes = 4000
)

// keepBig keeps a folder's biggest subfolders as nodes and folds the rest into Other.
func keepBig(n *duNode, max int, min int64) {
	sort.Slice(n.Kids, func(i, j int) bool { return n.Kids[i].Size > n.Kids[j].Size })
	cut := 0
	for cut < len(n.Kids) && cut < max && n.Kids[cut].Size >= min {
		cut++
	}
	for _, k := range n.Kids[cut:] {
		n.Other += k.Size
		n.OtherN++
	}
	if cut == 0 {
		n.Kids = nil
	} else {
		n.Kids = n.Kids[:cut:cut]
	}
}

// pruneTree folds folders smaller than a share of the whole into their parents until the tree has at most
// maxNodes folders, so a big disk's answer stays a few hundred kilobytes.
func pruneTree(root *duNode, maxNodes int) {
	min := root.Size / 2000
	if min < duKeepMin {
		min = duKeepMin
	}
	for {
		var walk func(n *duNode)
		walk = func(n *duNode) {
			keepBig(n, duKeepKids, min)
			for _, k := range n.Kids {
				walk(k)
			}
		}
		walk(root)
		if countNodes(root) <= maxNodes {
			return
		}
		min *= 2
	}
}

func countNodes(n *duNode) int {
	c := 1
	for _, k := range n.Kids {
		c += countNodes(k)
	}
	return c
}

// The biggest files of a scan, wherever they are: big logs, dumps and disk images hide deep in a tree.
type duFile struct {
	Path     string `json:"path"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"` // Unix seconds
}

type fileHeap []duFile

func (h fileHeap) Len() int           { return len(h) }
func (h fileHeap) Less(i, j int) bool { return h[i].Size < h[j].Size }
func (h fileHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *fileHeap) Push(x any)        { *h = append(*h, x.(duFile)) }
func (h *fileHeap) Pop() any {
	old := *h
	x := old[len(old)-1]
	*h = old[:len(old)-1]
	return x
}

type biggestFiles struct {
	max int
	h   fileHeap
}

func (b *biggestFiles) offer(f duFile) {
	if len(b.h) < b.max {
		heap.Push(&b.h, f)
	} else if f.Size > b.h[0].Size {
		b.h[0] = f
		heap.Fix(&b.h, 0)
	}
}

// sorted gives the files biggest first.
func (b *biggestFiles) sorted() []duFile {
	out := append([]duFile(nil), b.h...)
	sort.Slice(out, func(i, j int) bool { return out[i].Size > out[j].Size })
	return out
}
