package main

import (
	"fmt"
	"testing"
)

func TestKeepBigFoldsSmallFolders(t *testing.T) {
	n := &duNode{Kids: []*duNode{{Name: "a", Size: 5 << 20}, {Name: "b", Size: 100}, {Name: "c", Size: 9 << 20}, {Name: "d", Size: 200}}}
	keepBig(n, 40, duKeepMin)
	if len(n.Kids) != 2 || n.Kids[0].Name != "c" || n.Kids[1].Name != "a" {
		t.Fatalf("kept %+v", n.Kids)
	}
	if n.Other != 300 || n.OtherN != 2 {
		t.Fatalf("other %d (%d)", n.Other, n.OtherN)
	}
}

func TestPruneTreeLimitsNodes(t *testing.T) {
	root := &duNode{Name: "/"}
	for i := 0; i < 40; i++ {
		d := &duNode{Name: fmt.Sprint("d", i)}
		for j := 0; j < 40; j++ {
			d.Kids = append(d.Kids, &duNode{Name: fmt.Sprint("e", j), Size: int64(j+1) << 22})
			d.Size += int64(j+1) << 22
		}
		root.Kids = append(root.Kids, d)
		root.Size += d.Size
	}
	pruneTree(root, 200)
	if c := countNodes(root); c > 200 {
		t.Fatalf("%d nodes", c)
	}
	// Sizes are untouched: what was folded is in Other.
	var sum int64
	for _, k := range root.Kids {
		sum += k.Size
	}
	if sum+root.Other != root.Size {
		t.Fatalf("sizes don't add up: %d + %d != %d", sum, root.Other, root.Size)
	}
}

func TestBiggestFiles(t *testing.T) {
	b := biggestFiles{max: 3}
	for _, s := range []int64{5, 1, 9, 3, 7, 2} {
		b.offer(duFile{Path: fmt.Sprint(s), Size: s})
	}
	got := b.sorted()
	if len(got) != 3 || got[0].Size != 9 || got[1].Size != 7 || got[2].Size != 5 {
		t.Fatalf("%+v", got)
	}
}
