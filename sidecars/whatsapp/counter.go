package main

import (
	"sync"
	"time"
)

// windowCounter counts events and reports how many happened in the last hour. The total never resets in a run.
type windowCounter struct {
	mu    sync.Mutex
	now   func() time.Time
	times []time.Time
	total int
}

func newWindowCounter(now func() time.Time) *windowCounter {
	if now == nil {
		now = time.Now
	}
	return &windowCounter{now: now}
}

func (c *windowCounter) Add() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.total++
	c.times = append(c.times, c.now())
	c.trimLocked()
}

func (c *windowCounter) trimLocked() {
	cutoff := c.now().Add(-time.Hour)
	i := 0
	for i < len(c.times) && c.times[i].Before(cutoff) {
		i++
	}
	if i > 0 {
		c.times = append([]time.Time(nil), c.times[i:]...)
	}
}

type Counters struct {
	LastHour int `json:"lastHour"`
	Total    int `json:"total"`
}

func (c *windowCounter) Snapshot() Counters {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.trimLocked()
	return Counters{LastHour: len(c.times), Total: c.total}
}
