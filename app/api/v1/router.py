from fastapi import APIRouter

from app.api.v1 import health, price_watch, search

api_router = APIRouter(prefix="/api/v1")
api_router.include_router(health.router)
api_router.include_router(search.router)
api_router.include_router(price_watch.router)
