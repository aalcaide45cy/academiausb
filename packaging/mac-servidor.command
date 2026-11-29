#!/bin/bash
# AulaPortátil en modo servidor (para iPhone, iPad, Apple TV...)
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/AulaPortatil (Mac).command" -servidor
